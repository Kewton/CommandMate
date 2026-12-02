/**
 * The run behind `ask --headless` (Issue #4698, design-4698-lite §3・§4): one
 * `agy -p <request> --output-format json` as the leader of its own process group. Two
 * guards only: the machine lock `agy-headless`, taken without waiting, and a deadline
 * past which the whole group gets SIGTERM, then SIGKILL after `killGraceMs` (SIGINT /
 * SIGTERM / SIGHUP to this CLI, and agy's own exit, end the group the same way). The child's env is the
 * sanitized one without the asking session's identity, with `CM_RUN_ORIGIN=schedule`.
 * Known limit (PM Q2): a SIGKILLed CLI leaves agy's group running, and the recovered lock
 * lets the next run overlap it; a grandchild that leaves the group is not stopped.
 *
 * @module cli/utils/agy-headless-run
 */

import { spawn } from 'node:child_process';
import { sanitizeEnvForChildProcess } from '../../lib/security/env-sanitizer';
import { RUN_ORIGIN_ENV } from '../../lib/tool-policy/policy';
import { acquireMachineLockSync, machineLockRootOf } from '../../lib/verification/machine-lock-sync-core.generated';

/** The command started. Resolved on the child's `PATH`. */
export const AGY_COMMAND = 'agy';

/** The machine lock's name: `<root>/agy-headless.lock`. */
export const AGY_HEADLESS_LOCK_NAME = 'agy-headless';

/** The `--mode` values passed on. `auto` is not usable on this account (human check 2026-12-02). */
export const AGY_HEADLESS_MODES = ['plan', 'accept-edits'] as const;
export type AgyHeadlessMode = typeof AGY_HEADLESS_MODES[number];

/** The longest request passed to agy, in characters (never cut). */
export const AGY_HEADLESS_MAX_MESSAGE_LENGTH = 10_000;

/** The most output kept from agy (stdout and stderr together); past it the group is stopped. */
export const AGY_HEADLESS_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Replaceable in tests: the grace between the group's SIGTERM and its SIGKILL. */
export const agyHeadlessRunSeams = {
  killGraceMs: 5_000,
};

/** The variables naming the session that asked: the child is not that session. */
const SESSION_IDENTITY_ENV: readonly string[] = ['TMUX', 'TMUX_PANE', 'CM_WORKTREE_ID', 'CM_INSTANCE_ID', 'CM_CLI_TOOL'];

/** The argv agy receives. A new array each call. */
export function buildAgyHeadlessArgs(
  message: string,
  options: { mode?: AgyHeadlessMode; conversation?: string } = {},
): string[] {
  const args = ['-p', message, '--output-format', 'json'];
  if (options.mode !== undefined) args.push('--mode', options.mode);
  if (options.conversation !== undefined) args.push('--conversation', options.conversation);
  return args;
}

/** The child's environment: sanitized, no session identity, `CM_RUN_ORIGIN=schedule`. */
export function buildAgyHeadlessEnv(): NodeJS.ProcessEnv {
  const env = sanitizeEnvForChildProcess();
  for (const name of SESSION_IDENTITY_ENV) delete env[name];
  return { ...env, [RUN_ORIGIN_ENV]: 'schedule' };
}

/** The lock taken, who holds it, or why it could not be read (K7: not "another run"). */
export type AgyHeadlessLock =
  | { acquired: true; release: () => void }
  | { acquired: false; heldBy: string | null; unreadable: string | null };

/**
 * Take the machine lock `agy-headless` without waiting. `release` is called once, in a
 * `finally`: anything but `released` (a throw, `deferred`, ...) is said on stderr and left
 * to the next taker, which recovers a dead holder's lock.
 */
export function takeAgyHeadlessLock(): AgyHeadlessLock {
  const handle = acquireMachineLockSync(AGY_HEADLESS_LOCK_NAME, {
    root: machineLockRootOf(),
    timeoutMs: 0,
    ownerFields: { label: AGY_HEADLESS_LOCK_NAME },
  } as Parameters<typeof acquireMachineLockSync>[1]) as {
    acquired: boolean;
    heldBy?: string | null;
    unknown?: { point: string; path: string; code: string };
    release: () => unknown;
  };
  if (!handle.acquired) {
    const { unknown } = handle;
    return { acquired: false, heldBy: handle.heldBy ?? null, unreadable: unknown ? `${unknown.code} at ${unknown.path}` : null };
  }
  let released = false;
  return {
    acquired: true,
    release: () => {
      if (released) return;
      released = true;
      let outcome: unknown;
      try {
        outcome = handle.release();
      } catch (error) {
        outcome = (error as Error).message;
      }
      if (outcome !== 'released') {
        console.error(
          `Warning: the lock ${AGY_HEADLESS_LOCK_NAME} was not released (${String(outcome)}); `
          + 'the next ask --headless recovers it.',
        );
      }
    },
  };
}

/** How one run ended. */
export interface AgyHeadlessRun {
  /** agy's exit code, or null when it was ended by a signal or never started. */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** The deadline passed before agy ended and the group was stopped. */
  timedOut: boolean;
  /** This CLI got this signal and stopped the group. */
  interrupted: NodeJS.Signals | null;
  /** agy wrote more than {@link AGY_HEADLESS_MAX_OUTPUT_BYTES} and the group was stopped. */
  overflow: boolean;
  /** agy could not be started (ENOENT, a missing cwd, ...). */
  spawnError: Error | null;
}

/**
 * Signal the whole group led by `pgid`. A group already gone (ESRCH) is fine; any other
 * failure (EPERM on a group of zombies, on Darwin) is not thrown either.
 */
function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // gone, or not ours to signal
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait up to `ms` until nothing of the group led by `pgid` is left (ESRCH); whether it is gone. */
async function groupEnded(pgid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      process.kill(-pgid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    }
    if (Date.now() >= until) return false;
    await sleep(20);
  }
}

/** SIGTERM to what is left of the group, then SIGKILL once the grace has passed (review K1, K2). */
async function endGroup(pgid: number): Promise<void> {
  if (await groupEnded(pgid, 0)) return;
  signalGroup(pgid, 'SIGTERM');
  if (await groupEnded(pgid, agyHeadlessRunSeams.killGraceMs)) return;
  signalGroup(pgid, 'SIGKILL');
  await groupEnded(pgid, agyHeadlessRunSeams.killGraceMs);
}

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * Start agy once. Answers only after its group is ended — when agy exits, at the deadline,
 * on a signal or past the output limit: TERM, the grace, KILL — so the lock is never
 * released with the group alive. Output pipes a grandchild outside the group still holds
 * are not waited on past one more grace. Never rejects: every way it ends is in the answer.
 */
export function runAgyHeadless(options: {
  cwd: string;
  args: readonly string[];
  /** Milliseconds until the group is stopped. */
  timeoutMs: number;
}): Promise<AgyHeadlessRun> {
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    const run: AgyHeadlessRun = {
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      interrupted: null,
      overflow: false,
      spawnError: null,
    };
    let deadline: ReturnType<typeof setTimeout> | null = null;
    let ending = false;

    const child = spawn(AGY_COMMAND, [...options.args], {
      cwd: options.cwd,
      env: buildAgyHeadlessEnv(),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const closed = new Promise<void>((done) => child.once('close', () => done()));

    const finish = (): void => {
      for (const signal of FORWARDED_SIGNALS) process.removeListener(signal, onSignal);
      run.stdout = Buffer.concat(out).toString('utf8');
      run.stderr = Buffer.concat(err).toString('utf8');
      resolve(run);
    };

    /** Once: end the group, take what is left of its output, answer. */
    const end = (): void => {
      if (ending || child.pid === undefined) return;
      ending = true;
      if (deadline) clearTimeout(deadline);
      const pgid = child.pid;
      void (async () => {
        await endGroup(pgid);
        await Promise.race([closed, sleep(agyHeadlessRunSeams.killGraceMs)]);
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      })();
    };

    function onSignal(signal: NodeJS.Signals): void {
      if (run.interrupted === null) run.interrupted = signal;
      end();
    }
    for (const signal of FORWARDED_SIGNALS) process.on(signal, onSignal);

    const collect = (into: Buffer[]) => (chunk: Buffer): void => {
      if (run.overflow) return;
      size += chunk.length;
      if (size > AGY_HEADLESS_MAX_OUTPUT_BYTES) {
        run.overflow = true;
        end();
        return;
      }
      into.push(chunk);
    };
    child.stdout?.on('data', collect(out));
    child.stderr?.on('data', collect(err));

    child.once('error', (error: Error) => {
      // A spawn that failed never closes its stdio; one that ran is answered by end().
      if (child.pid === undefined) {
        run.spawnError = error;
        finish();
      }
    });
    child.once('exit', (code, signal) => {
      run.exitCode = code;
      run.signal = signal;
      // agy is gone: what it left in its group is ended the same way (design §4, K2).
      end();
    });

    if (child.pid !== undefined) {
      deadline = setTimeout(() => {
        run.timedOut = true;
        end();
      }, Math.max(0, options.timeoutMs));
    }
    // Nothing is typed into agy: the request is its argv.
    child.stdin?.end();
  });
}

/** What agy's `--output-format json` stdout says. */
export interface AgyHeadlessAnswer {
  response: string;
  conversationId: string | null;
  status: string | null;
}

/** Read agy's JSON answer, or null when stdout is not that JSON. */
export function parseAgyHeadlessOutput(stdout: string): AgyHeadlessAnswer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.response !== 'string') return null;
  return {
    response: record.response,
    conversationId: typeof record.conversation_id === 'string' ? record.conversation_id : null,
    status: typeof record.status === 'string' ? record.status : null,
  };
}

/** The last `count` lines of `text`, for a stderr report. */
export function lastLines(text: string, count = 20): string[] {
  const lines = text.replace(/\n+$/, '').split('\n');
  return lines.slice(-count);
}
