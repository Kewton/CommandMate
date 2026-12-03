/**
 * The run behind `ask --headless` (Issue #4698, design-4698-lite §3・§4): one
 * `agy -p <request> --output-format json` as the leader of its own process group. Two
 * guards only: the machine lock `agy-headless`, taken without waiting, and a deadline
 * past which the whole group gets SIGTERM, then SIGKILL after `killGraceMs` (SIGINT /
 * SIGTERM / SIGHUP to this CLI, and agy's own exit, end the group the same way). The child's env is the
 * sanitized one without the asking session's identity, with `CM_RUN_ORIGIN=schedule`.
 * Known limits (PM Q2, review r2 R1・R6): a SIGKILLed CLI leaves agy's group running, and the
 * recovered lock lets the next run overlap it; a grandchild that leaves the group is not
 * stopped; a group KILL cannot end is reported, not waited on; a reused PGID is not told apart.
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

/** Replaceable in tests. */
export const agyHeadlessRunSeams = {
  /** The grace between the group's SIGTERM and its SIGKILL, and after the SIGKILL. */
  killGraceMs: 5_000,
  /** Once the group is gone, how long its pipes may stay open (a grandchild outside it). */
  drainMs: 200,
  /** Every signal to the group and every look at it go through here. */
  kill: (pid: number, signal: NodeJS.Signals | 0): void => {
    process.kill(pid, signal);
  },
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

/** The lock taken, who holds it, or why it could not be read or taken (K7, #4723: not "another run"). */
export type AgyHeadlessLock =
  | { acquired: true; release: () => boolean }
  | { acquired: false; heldBy: string | null; unreadable: string | null };

/** The directory the lock `agy-headless` is taken under (`CM_VERIFY_LOCK_ROOT`, else `~/.commandmate/locks`). */
export function agyHeadlessLockRoot(): string {
  return machineLockRootOf();
}

type MachineLockHandle = {
  acquired: boolean;
  heldBy?: string | null;
  unknown?: { point: string; path: string; code: string };
  release: () => unknown;
};

/** `<code> at <path>` of a thrown errno error, else the first line of what was thrown (#4723). */
function thrownReason(error: unknown): string {
  const { code, path } = (error ?? {}) as { code?: unknown; path?: unknown };
  if (typeof code === 'string' && code !== '' && typeof path === 'string' && path !== '') return `${code} at ${path}`;
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n')[0] || 'unknown error';
}

/** The `code` of a thrown errno error, else null (#4723 review P3-2). */
function thrownCode(error: unknown): string | null {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === 'string' && code !== '' ? code : null;
}

/** The errno codes that say the lock's root or what is in it is not the user's to write (#4723 review P3-2). */
const LOCK_PERMISSION_CODES: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EROFS']);

/** Whether the code of a lock not read or taken is about permissions (EACCES / EPERM / EROFS). */
export function isAgyHeadlessLockPermissionCode(code: string | null): boolean {
  return code !== null && LOCK_PERMISSION_CODES.has(code);
}

/** {@link takeAgyHeadlessLock}'s answer, with the errno code of an `unreadable` lock (null when none). */
export interface AgyHeadlessLockAttempt {
  lock: AgyHeadlessLock;
  code: string | null;
}

/**
 * Take the machine lock `agy-headless` without waiting; a lock core that throws is answered as
 * `unreadable` (#4723). `release` is called once, in a `finally`: anything but `released`
 * (a throw, `deferred`, ...) is said on stderr and left to the next taker, which recovers a
 * dead holder's lock. Whether it was `released`.
 */
export function takeAgyHeadlessLock(): AgyHeadlessLock {
  return attemptAgyHeadlessLock().lock;
}

/**
 * {@link takeAgyHeadlessLock}, also answering the errno code it judged an `unreadable` lock by,
 * so the caller can tell a permission from any other reason without reading the text back
 * (#4723 review P3-2). The lock's shape is the same one `takeAgyHeadlessLock` answers.
 */
export function attemptAgyHeadlessLock(): AgyHeadlessLockAttempt {
  let handle: MachineLockHandle;
  // #4723: a throw (EACCES making the queue under a root it cannot write) is a lock that could
  // not be taken, said as K7's is — never Node's raw error. Only the acquire is caught.
  try {
    handle = acquireMachineLockSync(AGY_HEADLESS_LOCK_NAME, {
      root: machineLockRootOf(),
      timeoutMs: 0,
      ownerFields: { label: AGY_HEADLESS_LOCK_NAME },
    } as Parameters<typeof acquireMachineLockSync>[1]) as MachineLockHandle;
  } catch (error) {
    return { lock: { acquired: false, heldBy: null, unreadable: thrownReason(error) }, code: thrownCode(error) };
  }
  if (!handle.acquired) {
    const { unknown } = handle;
    return {
      lock: { acquired: false, heldBy: handle.heldBy ?? null, unreadable: unknown ? `${unknown.code} at ${unknown.path}` : null },
      code: unknown ? unknown.code : null,
    };
  }
  let released: boolean | null = null;
  const lock: AgyHeadlessLock = {
    acquired: true,
    release: () => {
      if (released !== null) return released;
      let outcome: unknown;
      try {
        outcome = handle.release();
      } catch (error) {
        outcome = (error as Error).message;
      }
      released = outcome === 'released';
      if (!released) {
        console.error(
          `Warning: the lock ${AGY_HEADLESS_LOCK_NAME} was not released (${String(outcome)}); `
          + 'the next ask --headless tries to recover it and exits 1 if it cannot read it.',
        );
      }
      return released;
    },
  };
  return { lock, code: null };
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
  /** agy's pid, the group's id; null when it never started. */
  pgid: number | null;
  /**
   * The group was seen gone (ESRCH) before this answer. False when it was still there at the
   * end of the stop deadline (KILL refused, an unkillable wait), or when agy never started.
   */
  groupGone: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether nothing of the group led by `pgid` is left: ESRCH only (EPERM, or no error, is not gone). */
function groupGone(pgid: number): boolean {
  try {
    agyHeadlessRunSeams.kill(-pgid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Wait until the group is seen gone, `ms` have passed on the monotonic clock, or
 * `hurried()` (a signal while stopping); whether it was seen gone.
 */
async function watchGroup(pgid: number, ms: number, hurried: () => boolean = () => false): Promise<boolean> {
  const until = performance.now() + ms;
  for (;;) {
    if (groupGone(pgid)) return true;
    if (hurried() || performance.now() >= until) return false;
    await sleep(20);
  }
}

/**
 * The one owner of stopping the group (review r2 R1・R2・R3): SIGTERM, the grace (cut short
 * by `hurried`), SIGKILL, the grace again. Whether the group was seen gone; a failed send
 * (gone, EPERM) is not thrown, the look after it decides.
 */
async function endGroup(pgid: number, hurried: () => boolean): Promise<boolean> {
  for (const [signal, cut] of [['SIGTERM', hurried], ['SIGKILL', undefined]] as const) {
    try {
      agyHeadlessRunSeams.kill(-pgid, signal);
    } catch {
      // gone, or not ours to signal: the look decides
    }
    if (await watchGroup(pgid, agyHeadlessRunSeams.killGraceMs, cut)) return true;
  }
  return false;
}

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * Start agy once. When agy exits, at the deadline, on a signal or past the output limit, its
 * group is ended (TERM, the grace, KILL, the grace) and the answer comes only once the group
 * is seen gone or that has run out — `groupGone` says which. A signal while stopping (an
 * automatic stop included; the first while running takes the grace) skips the rest of the
 * TERM grace, not the look after KILL. Once the group is gone its pipes get `drainMs` more (a grandchild
 * outside it may hold them); otherwise none. Never rejects: every way it ends is in the answer.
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
      pgid: null,
      groupGone: false,
    };
    let deadline: ReturnType<typeof setTimeout> | null = null;
    let ending = false;
    let hurry = false;

    const child = spawn(AGY_COMMAND, [...options.args], {
      cwd: options.cwd,
      env: buildAgyHeadlessEnv(),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const closed = new Promise<void>((done) => child.once('close', () => done()));
    run.pgid = child.pid ?? null;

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
        run.groupGone = await endGroup(pgid, () => hurry);
        await Promise.race([closed, sleep(run.groupGone ? agyHeadlessRunSeams.drainMs : 0)]);
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      })();
    };

    function onSignal(signal: NodeJS.Signals): void {
      if (run.interrupted === null) run.interrupted = signal;
      // A signal while stopping (an automatic stop too): on to the KILL (its look is not skipped).
      if (ending) hurry = true;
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
