/**
 * One headless agy run: `agy -p <message>` in the worktree, with the seat handed to its
 * process group (Issue #4698, design-4698-v4 §2-4・§11-6・§11-7・§11-9; rca-4698-ab §1).
 *
 * The argv agy receives is `['-p', message]` and nothing else: no flag that lifts agy's
 * own permission checks, no model, no output format (I6). The CLI refuses a message that
 * starts with `-` before anything is built.
 *
 * ## The sentry, and "write before it moves" (S4)
 *
 * The child is a sentry, `/bin/sh -c` {@link AGY_HEADLESS_SENTRY_SCRIPT} `<agy> -p <message>`,
 * started detached: it leads a new process group (pgid = its pid) and waits on `read`
 * before agy has run a single instruction. The message reaches agy through `"$@"`, never
 * as shell text. Only once the seat is handed to that group (`handOff`) and the start is
 * recorded does the CLI write the one line `read` waits for. Either failing: no line is
 * written, the group is stopped, agy ran 0 times. A CLI killed before the line closes the
 * pipe: `read` fails and agy never starts.
 *
 * ## The sentry holds the number (S7, rca-4698-r2 §2-3)
 *
 * The sentry does not `exec`: it stays the group's leader and starts agy as its child, in a
 * subshell that first restores the default handling of TERM / INT / HUP (the sentry itself
 * ignores them; agy is not changed and does not ignore them). agy's exit status comes back
 * on fd 3; the sentry then waits on its stdin, which the CLI keeps open, so it ends only by
 * the CLI's SIGKILL to the group (or its stdin's EOF: the CLI is gone). While the sentry's
 * `'exit'` has not come, Node has not reaped it, so the number P is its pid and `-P` its
 * group: {@link sendToOwnGroup} — the only sender of the group's signals — sends only then.
 * After the KILL nothing is ever sent to the number again, only observed (S2・S3).
 *
 * ## One way to stop (S5)
 *
 * However a run ends — agy exits (0 or not), it writes more than
 * {@link AGY_HEADLESS_MAX_COMBINED_OUTPUT}, `--timeout`, a signal to the CLI — it goes
 * through {@link drainGroup}: SIGTERM to the group (the sentry ignores it), the grace,
 * SIGKILL to the group (the sentry included), then wait for `kill(-pgid, 0)` to answer
 * ESRCH (the core's observer: EPERM and any other failure are "unknown", never "gone").
 * The waits are on the monotonic clock (S8). The end of agy is its status on fd 3 (or the
 * sentry's `'exit'`); `'close'` only ends the collection of the output. The seat is released
 * only after the group was seen gone and the end recorded; otherwise it stays with the
 * group (S1・S3). Inside `process.on('exit')` nothing can be awaited: {@link drainGroupNow}
 * sends SIGTERM and SIGKILL through {@link sendToOwnGroup} and returns — the seat stays with
 * the group, and the next take recovers it once the group is gone. Once the run is over the
 * sentry's handle and pipes no longer keep the CLI alive (codex r2 P2-1).
 *
 * ## The child's environment (§11-6)
 *
 * The sanitized environment (no credentials, no hook receiver, no `CM_HOOK_*`), without
 * the identity of the session that asked ({@link AGY_HEADLESS_SESSION_IDENTITY_ENV}), and
 * `CM_RUN_ORIGIN=schedule` last: a `commandmate send` made from inside agy is judged as
 * unattended and refused for antigravity.
 *
 * Not `execToolProcess`: that one closes stdin at once (the sentry would read EOF) and is
 * the Schedule's (I12). This file reads no files and names no credential path (I7).
 *
 * Imports node built-ins and relative paths only (the CLI build has no `@/`).
 *
 * @module lib/antigravity/headless-run
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import type { Readable, Writable } from 'node:stream';
import * as core from '../verification/machine-lock-sync-core.generated';
import { sanitizeEnvForChildProcess } from '../security/env-sanitizer';
import { stripAnsi } from '../detection/ansi';
import { RUN_ORIGIN_ENV } from '../tool-policy/policy';
import { agyHeadlessSeams, monotonicNow, seatFreed, type AgyHeadlessReleaseResult, type AgyHeadlessSeatPort } from './headless-lock';

/** agy's executable, looked up on the child's PATH. */
export const AGY_COMMAND = 'agy';

/**
 * The longest message (characters): the Schedule's `MAX_MESSAGE_LENGTH`. Longer is
 * refused, never cut (§11-9). The same number is pinned by a test against the executor's.
 */
export const AGY_HEADLESS_MAX_MESSAGE_LENGTH = 10_000;

/**
 * The most agy may write, stdout and stderr COMBINED (bytes; the Schedule's
 * `MAX_OUTPUT_SIZE`, 10 MB). One count for both streams: past it the group is stopped.
 */
export const AGY_HEADLESS_MAX_COMBINED_OUTPUT = 10 * 1024 * 1024;

/** The most of agy's answer printed (bytes): the Schedule's `MAX_STORED_OUTPUT_SIZE` (100 KB). */
export const AGY_HEADLESS_MAX_PRINTED_OUTPUT = 100 * 1024;

/** How many of the last lines of agy's stderr the CLI passes on. */
export const AGY_HEADLESS_STDERR_TAIL_LINES = 20;

/** The sentry's shell, by absolute path (never the PATH's `sh`). */
export const AGY_HEADLESS_SENTRY_SHELL = '/bin/sh';

/**
 * The sentry (S7): ignore TERM / INT / HUP; keep its own stderr off agy's (fd 4 is agy's);
 * wait for one line (EOF: end, agy never ran); run agy (`$0`, argv `$@`) as a child with the
 * signals' default restored, stdin `/dev/null`, without fd 3 / 4; write agy's status to fd 3;
 * then wait on stdin until the CLI's SIGKILL (or EOF).
 */
export const AGY_HEADLESS_SENTRY_SCRIPT =
  'trap "" TERM INT HUP; exec 4>&2 2>/dev/null; read _ || exit 0; ( trap - TERM INT HUP; exec "$0" "$@" </dev/null 2>&4 3>&- 4>&- ); echo "$?" >&3; exec 3>&-; read _; exit 0';

/**
 * The variables naming the session that asked: dropped from the child, which is not
 * that session (§11-6). `CM_RUN_ORIGIN` is written last, over whatever was there.
 */
export const AGY_HEADLESS_SESSION_IDENTITY_ENV: readonly string[] = ['TMUX', 'TMUX_PANE', 'CM_WORKTREE_ID', 'CM_INSTANCE_ID', 'CM_CLI_TOOL'];

/** The argv agy receives: `['-p', message]`, a new array each call. */
export function buildAgyHeadlessArgs(message: string): string[] {
  return ['-p', message];
}

/** The sentry's argv after the shell: the script, agy's path as `$0`, agy's argv as `$@`. */
export function buildAgySentryArgv(agyPath: string, message: string): string[] {
  return ['-c', AGY_HEADLESS_SENTRY_SCRIPT, agyPath, ...buildAgyHeadlessArgs(message)];
}

/** The child's environment (§11-6). */
export function buildAgyHeadlessEnv(): NodeJS.ProcessEnv {
  const env = sanitizeEnvForChildProcess();
  for (const name of AGY_HEADLESS_SESSION_IDENTITY_ENV) delete env[name];
  return { ...env, [RUN_ORIGIN_ENV]: 'schedule' };
}

// ---------------------------------------------------------------------------
// The group
// ---------------------------------------------------------------------------

/** A three-valued observation of the group (the core's). */
export interface GroupObservation {
  state: 'alive' | 'gone' | 'unknown';
  code?: string;
}

/** The steps before agy may move, in order. */
export type AgyHeadlessStartStep = 'hand-off' | 'record-start' | 'signal';
/** The steps after the run ended, in order. */
export type AgyHeadlessEndStep = 'drain' | 'record-end' | 'release';

export const AGY_HEADLESS_START_STEPS: readonly AgyHeadlessStartStep[] = ['hand-off', 'record-start', 'signal'];
export const AGY_HEADLESS_END_STEPS: readonly AgyHeadlessEndStep[] = ['drain', 'record-end', 'release'];

/** What a run uses from outside (a test replaces one to show what it guards). */
export interface AgyHeadlessDeps {
  /** `process.kill`. */
  kill: (target: number, signal: NodeJS.Signals) => void;
  /** `kill(-pgid, 0)`, three-valued. */
  observeGroup: (pgid: number) => GroupObservation;
  /** The pids in the group (`pgrep -g`), or null when that could not be read. Only shortens the grace. */
  listGroup?: (pgid: number) => number[] | null;
  startSteps: readonly AgyHeadlessStartStep[];
  endSteps: readonly AgyHeadlessEndStep[];
}

/** The product's: `process.kill`, the core's observer (with the seams' hooks), the steps in order. */
export function defaultAgyHeadlessDeps(): AgyHeadlessDeps {
  const observer = core.makeObserver(agyHeadlessSeams.coreHooks ?? {}) as {
    group: (point: string, pgid: number) => GroupObservation;
  };
  return {
    kill: (target, signal) => {
      process.kill(target, signal);
    },
    observeGroup: (pgid) => observer.group('drain-group', pgid),
    listGroup: listGroupMembers,
    startSteps: AGY_HEADLESS_START_STEPS,
    endSteps: AGY_HEADLESS_END_STEPS,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `pgrep -g <pgid>`: the members' pids ([] when none), or null when pgrep could not answer. */
export function listGroupMembers(pgid: number): number[] | null {
  const answer = spawnSync('/usr/bin/pgrep', ['-g', String(pgid)], { encoding: 'utf8', timeout: 2_000 });
  if (answer.error || answer.status === null) return null;
  if (answer.status === 1) return [];
  if (answer.status !== 0) return null;
  return answer.stdout.split('\n').map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0);
}

/** The sentry as the stop reads it: its pid, and whether its `'exit'` came (a ChildProcess is one). */
export interface AgyHeadlessSentry {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | string | null;
}

/**
 * The only sender of the group's signals (S7): `kill(-P, signal)` only while the sentry's
 * `'exit'` has not come (its `exitCode` and `signalCode` both null — Node has not reaped
 * it, so P is still its pid and `-P` its group). Answers whether it sent.
 */
export function sendToOwnGroup(sentry: AgyHeadlessSentry, signal: NodeJS.Signals, deps: Pick<AgyHeadlessDeps, 'kill'>): boolean {
  if (sentry.exitCode !== null || sentry.signalCode !== null) return false;
  try {
    deps.kill(-sentry.pid, signal);
  } catch {
    // ESRCH: gone already; EPERM and the rest: the observation says so
  }
  return true;
}

/**
 * Poll the group until it is gone or `ms` ran out on the monotonic clock (S8); the last
 * observation. `sentryAlone`: the grace may end early once `pgrep` lists the sentry and
 * nothing else (nothing of agy is left to stop gently; the sentry, blocked on its stdin,
 * starts nothing more).
 */
async function waitGroupGone(pgid: number, ms: number, deps: AgyHeadlessDeps, sentryAlone = false): Promise<GroupObservation> {
  const until = monotonicNow() + ms;
  for (;;) {
    const seen = deps.observeGroup(pgid);
    if (seen.state === 'gone' || monotonicNow() >= until) return seen;
    if (sentryAlone && deps.listGroup) {
      const members = deps.listGroup(pgid);
      if (members !== null && members.length === 1 && members[0] === pgid) return seen;
    }
    await sleep(agyHeadlessSeams.timing.pollMs);
  }
}

/**
 * The one way a run is stopped (S5・S7): SIGTERM to the group (the sentry ignores it), wait
 * up to the grace for the group to be gone (or for `pgrep` to list the sentry alone), SIGKILL to the group (only while the sentry is
 * held), then wait up to the settle. Answers the last observation: `gone` only on ESRCH.
 * The sentry's own `'exit'` is reaped by node meanwhile (a leader not reaped is still a member).
 */
export async function drainGroup(sentry: AgyHeadlessSentry, deps: AgyHeadlessDeps = defaultAgyHeadlessDeps()): Promise<GroupObservation> {
  const { graceMs, settleMs } = agyHeadlessSeams.timing;
  sendToOwnGroup(sentry, 'SIGTERM', deps);
  const first = await waitGroupGone(sentry.pid, graceMs, deps, true);
  if (first.state === 'gone') return first;
  sendToOwnGroup(sentry, 'SIGKILL', deps);
  return waitGroupGone(sentry.pid, settleMs, deps);
}

/** Inside `process.on('exit')`: SIGTERM and SIGKILL through {@link sendToOwnGroup}; nothing awaited, nothing released. */
export function drainGroupNow(sentry: AgyHeadlessSentry, deps: Pick<AgyHeadlessDeps, 'kill'> = defaultAgyHeadlessDeps()): void {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) sendToOwnGroup(sentry, signal, deps);
}

/** agy's end as the sentry wrote it on fd 3: a code, or the signal of a status over 128. */
function agyEndOf(status: number | null): { code: number | null; signal: NodeJS.Signals | null } {
  if (status === null) return { code: null, signal: null };
  if (status > 128) {
    const name = Object.entries(osConstants.signals).find(([, number]) => number === status - 128)?.[0];
    if (name) return { code: null, signal: name as NodeJS.Signals };
  }
  return { code: status, signal: null };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** How a run ended. */
export type AgyHeadlessEnd =
  /** agy exited by itself (`exitCode` 0 or not). */
  | 'exited'
  /** The sentry could not be started: nothing ran. */
  | 'spawn-failed'
  /** The seat could not be handed over, the start not recorded, or the sentry was gone before the line: agy ran 0 times. */
  | 'not-started'
  /** `--timeout` ran out (whatever agy exited with afterwards). */
  | 'timed-out'
  /** Stopped because the CLI was signalled. */
  | 'stopped'
  /** agy was killed by a signal from outside. */
  | 'signaled'
  /** agy wrote more than {@link AGY_HEADLESS_MAX_COMBINED_OUTPUT}. */
  | 'output-limit';

/** Why agy was not started. */
export type AgyHeadlessNotStarted = 'hand-off' | 'record-start' | 'sentry';

/** Why the seat was kept (not released). */
export type AgyHeadlessSeatKept =
  /** The group was not seen gone (still there, or the observation failed). */
  | 'group'
  /** The end of the run could not be recorded. */
  | 'end-record'
  /** The release did not free it. */
  | 'release';

/** What a run left. */
export interface AgyHeadlessResult {
  end: AgyHeadlessEnd;
  /** Whether the line was written to the sentry (agy was let run). */
  started: boolean;
  notStarted: AgyHeadlessNotStarted | null;
  exitCode: number | null;
  signal: string | null;
  /** agy's stdout, ANSI dropped. */
  stdout: string;
  /** agy's stderr, ANSI dropped. */
  stderr: string;
  error: string | null;
  /** The group after the stop (`gone` only on ESRCH). */
  group: GroupObservation;
  /** Null when the seat was freed. */
  seatKept: AgyHeadlessSeatKept | null;
  release: AgyHeadlessReleaseResult | null;
  /** Why the start or the end could not be recorded. */
  recordError: string | null;
}

/** A run in progress. */
export interface AgyHeadlessRun {
  /** The sentry's pid (= the group's id; agy is its child), or undefined when it could not be started. */
  pid: number | undefined;
  /** Stop the run because the CLI was signalled (the stop is {@link drainGroup}). */
  stop: (signal: NodeJS.Signals) => void;
  /** The `'exit'` handler's stop ({@link drainGroupNow}); nothing once the run is drained. */
  stopNow: () => void;
  /** Called once agy was let run (the line written). */
  onStarted: Promise<void>;
  done: Promise<AgyHeadlessResult>;
}

export interface StartAgyHeadlessOptions {
  /** The worktree. */
  cwd: string;
  /** > 0: the run is stopped and ends `timed-out`. */
  timeoutMs: number;
  /** agy's absolute path (looked up on the child's PATH by the caller). */
  agyPath: string;
  seat: AgyHeadlessSeatPort;
}

/**
 * Start a run: the sentry, the steps before agy moves, the wait, the stop, the steps
 * after. The seat port is released only by the `release` step (see the module header).
 */
export function startAgyHeadless(
  message: string,
  options: StartAgyHeadlessOptions,
  deps: AgyHeadlessDeps = defaultAgyHeadlessDeps(),
): AgyHeadlessRun {
  const seams = agyHeadlessSeams;
  let child: ChildProcess | null = null;
  let spawnError: string | null = null;
  try {
    child = spawn(AGY_HEADLESS_SENTRY_SHELL, buildAgySentryArgv(options.agyPath, message), {
      cwd: options.cwd,
      env: buildAgyHeadlessEnv(),
      detached: true,
      // 0: the line (kept open until the KILL), 1 / 2: agy's output, 3: agy's exit status
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    spawnError = error instanceof Error ? error.message : String(error);
  }
  const pid = child?.pid;
  let drained = false;
  let markStarted: () => void = () => {};
  const onStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let trigger: (why: 'timeout' | 'output-limit' | 'stop') => void = () => {};
  const triggered = new Promise<'timeout' | 'output-limit' | 'stop'>((resolve) => {
    trigger = resolve;
  });
  let timedOut = false;
  let outputLimit = false;
  let stoppedBy: NodeJS.Signals | null = null;

  const done = (async (): Promise<AgyHeadlessResult> => {
    const blank = { stdout: '', stderr: '', exitCode: null, signal: null };
    if (child === null || typeof pid !== 'number') {
      if (child !== null && spawnError === null) {
        spawnError = await new Promise<string>((resolve) => child?.once('error', (error) => resolve(error.message)));
      }
      const release = options.seat.release();
      return {
        ...blank,
        end: 'spawn-failed',
        started: false,
        notStarted: null,
        error: spawnError ?? 'the sentry could not be started',
        group: { state: 'gone' },
        seatKept: seatFreed(release) ? null : 'release',
        release,
        recordError: null,
      };
    }
    const proc = child;
    proc.on('error', () => {});
    let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const exited = new Promise<void>((resolve) => {
      proc.once('exit', (code, signal) => {
        exit = { code, signal };
        resolve();
      });
    });
    const closed = new Promise<void>((resolve) => proc.once('close', () => resolve()));
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    const collect = (into: Buffer[]) => (chunk: Buffer): void => {
      if (outputLimit) return;
      size += chunk.length;
      if (size > AGY_HEADLESS_MAX_COMBINED_OUTPUT) {
        outputLimit = true;
        trigger('output-limit');
        return;
      }
      into.push(chunk);
    };
    proc.stdout?.on('data', collect(out));
    proc.stderr?.on('data', collect(err));
    const line = proc.stdin as Writable | null;
    line?.on('error', () => {});
    // agy's status: the sentry writes it on fd 3 and closes it (agy and its brood never hold fd 3)
    const statusPipe = (proc.stdio[3] ?? null) as Readable | null;
    let statusText = '';
    const agyEnded = new Promise<void>((resolve) => {
      if (statusPipe === null) return;
      statusPipe.on('error', () => resolve());
      statusPipe.on('data', (chunk: Buffer) => {
        statusText += chunk.toString('utf8');
      });
      statusPipe.once('end', () => resolve());
      statusPipe.once('close', () => resolve());
    });
    seams.onStep?.('spawned', pid);

    let notStarted: AgyHeadlessNotStarted | null = null;
    let started = false;
    let startRecorded = false;
    let recordError: string | null = null;
    for (const step of deps.startSteps) {
      if (notStarted !== null) break;
      if (step === 'hand-off') {
        if (!options.seat.handOff(pid, pid)) notStarted = 'hand-off';
        else seams.onStep?.('handed-off');
      } else if (step === 'record-start') {
        const failed = options.seat.recordStart();
        if (failed !== null) {
          notStarted = 'record-start';
          recordError = failed;
        } else {
          startRecorded = true;
          seams.onStep?.('start-recorded');
        }
      } else {
        // codex r2 P2-2: agy was let run only once the line was written (EPIPE: the sentry was gone)
        const wrote = await new Promise<boolean>((resolve) => {
          if (line === null || line.destroyed || !line.writable) {
            resolve(false);
            return;
          }
          line.write('go\n', (error) => resolve(!error));
        });
        if (!wrote) {
          notStarted = 'sentry';
        } else {
          started = true;
          seams.onStep?.('signalled');
          markStarted();
        }
      }
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    if (notStarted === null) {
      if (options.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          trigger('timeout');
        }, options.timeoutMs);
      }
      await Promise.race([agyEnded, exited, triggered]);
    }
    if (timer) clearTimeout(timer);

    let group: GroupObservation | null = null;
    let endFailed = false;
    let release: AgyHeadlessReleaseResult | null = null;
    for (const step of deps.endSteps) {
      if (step === 'drain') {
        group = await drainGroup(proc as AgyHeadlessSentry, deps);
        drained = true;
      } else if (step === 'record-end') {
        if (!startRecorded || (group !== null && group.state !== 'gone')) continue;
        const failed = options.seat.recordEnd();
        if (failed !== null) {
          endFailed = true;
          recordError = failed;
        }
      } else {
        if ((group !== null && group.state !== 'gone') || endFailed) continue;
        release = options.seat.release();
      }
    }
    const seen: GroupObservation = group ?? { state: 'unknown', code: 'ENOTDRAINED' };

    // The output: the pipes close once every holder is gone; never waited on past that.
    await Promise.race([closed, sleep(seen.state === 'gone' ? 500 : 50)]);
    // codex r2 P2-1: the sentry's handle and pipes no longer keep this process alive
    for (const stream of proc.stdio) stream?.destroy();
    proc.unref();

    const ended = exit as { code: number | null; signal: NodeJS.Signals | null } | null;
    const status = /^\d+$/.test(statusText.trim()) ? Number(statusText.trim()) : null;
    const agy = status !== null ? agyEndOf(status) : { code: null, signal: ended?.signal ?? null };
    let end: AgyHeadlessEnd = 'exited';
    if (notStarted !== null) end = 'not-started';
    else if (outputLimit) end = 'output-limit';
    else if (timedOut) end = 'timed-out';
    else if (stoppedBy !== null) end = 'stopped';
    else if (agy.signal) end = 'signaled';

    let seatKept: AgyHeadlessSeatKept | null = null;
    if (seen.state !== 'gone') seatKept = 'group';
    else if (endFailed) seatKept = 'end-record';
    else if (!seatFreed(release)) seatKept = 'release';

    return {
      end,
      started,
      notStarted,
      exitCode: agy.code,
      signal: agy.signal,
      stdout: stripAnsi(Buffer.concat(out).toString('utf8')),
      stderr: stripAnsi(Buffer.concat(err).toString('utf8')),
      error: null,
      group: seen,
      seatKept,
      release,
      recordError,
    };
  })();

  return {
    pid,
    stop: (signal) => {
      if (stoppedBy === null) stoppedBy = signal;
      trigger('stop');
    },
    stopNow: () => {
      if (!drained && child !== null && typeof pid === 'number') drainGroupNow(child as AgyHeadlessSentry, deps);
    },
    onStarted,
    done,
  };
}

/** At most the last `count` non-empty lines of `text`. */
export function lastLines(text: string, count: number = AGY_HEADLESS_STDERR_TAIL_LINES): string[] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  return lines.slice(-count);
}

/** The byte length of the UTF-8 sequence a lead byte starts, or 0 for a byte that leads none. */
function sequenceLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xf0 && lead < 0xf8) return 4;
  if (lead >= 0xe0) return 3;
  if (lead >= 0xc0) return 2;
  return 0;
}

/**
 * agy's answer as printed: cut at {@link AGY_HEADLESS_MAX_PRINTED_OUTPUT} bytes, never
 * inside a character (an incomplete UTF-8 sequence at the cut is dropped), with a note.
 */
export function printableOutput(stdout: string): { output: string; truncated: boolean } {
  const bytes = Buffer.from(stdout, 'utf-8');
  if (bytes.length <= AGY_HEADLESS_MAX_PRINTED_OUTPUT) return { output: stdout, truncated: false };
  let cut = AGY_HEADLESS_MAX_PRINTED_OUTPUT;
  let lead = cut - 1;
  while (lead > 0 && (bytes[lead] & 0xc0) === 0x80) lead--;
  if (lead + sequenceLength(bytes[lead]) > cut) cut = lead;
  return { output: bytes.subarray(0, cut).toString('utf-8'), truncated: true };
}
