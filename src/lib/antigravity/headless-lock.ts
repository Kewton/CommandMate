/**
 * The seat of the headless agy run (Issue #4698, design-4698-v4 §2-3・§11-1・§11-2・§11-4):
 * the machine lock `agy-headless`, taken without waiting, and the state file beside it.
 *
 * ## The lock
 *
 * A thin wrapper over the machine lock's core (`acquireMachineLockSync`, the steps
 * verify / precheck / merge-pr already use). It only names the lock and calls the core
 * with `timeoutMs: 0`; every judgement (the tickets of #4277, a dead holder, pid reuse)
 * is the core's. A take that finds the lock held leaves no live ticket: the core marks
 * its own ticket done (#4277 keeps the done tickets and the largest one).
 *
 * The root is `machineLockRootOf(process.env)` only (`CM_VERIFY_LOCK_ROOT`, else
 * `~/.commandmate/locks`): this module takes no root of its own, because the core picks
 * the generation chain from the environment's root, and a root handed in as an argument
 * put the chain in the real `~/.commandmate/locks` (§11-4).
 *
 * ## The state file (`<root>/agy-headless.state`)
 *
 * Outside `.lock` / `.queue` / `.gen` (a file inside `.lock` is moved aside on a recovery
 * and removed on release, so an interval kept there never took effect, §11-2・§11-3).
 * JSON, times in epoch ms:
 *
 *   childPid / childStartedAt   the agy of the run in progress (written right after the
 *                               spawn, removed once it ended): a lock whose owner died
 *                               while its agy lives is still busy
 *   startedAt / endedAt         the last run's start and end: the interval counts from
 *                               the later of the two (a run whose CLI died has no end)
 *
 * This is the one headless file that touches the file system: the state file, and the
 * check that the worktree path the server answered is a directory here.
 *
 * Imports node built-ins and the core by relative path only (the CLI build has no `@/`).
 *
 * @module lib/antigravity/headless-lock
 */

import fs from 'node:fs';
import path from 'node:path';
import * as core from '../verification/machine-lock-sync-core.generated';

/** The machine lock's name. */
export const AGY_HEADLESS_LOCK_NAME = 'agy-headless';

/**
 * How far apart two readings of one process's start may be and still name the same
 * process (`ps -o etime=` has a resolution of one second; the core's slack).
 */
const START_MATCH_SLACK_MS: number = core.PID_REUSE_SLACK_MS;

/** The record of the state file. */
export interface AgyHeadlessState {
  childPid?: number;
  childStartedAt?: number;
  startedAt?: number;
  endedAt?: number;
}

/** A take of the lock: held (release it once), or not. */
export type AgyHeadlessLock =
  | { acquired: true; release: () => void; warnings: string[] }
  | { acquired: false; heldBy: string | null; unknown: boolean; warnings: string[] };

/** The lock root, from the environment only. */
function lockRoot(): string {
  return core.machineLockRootOf(process.env) as string;
}

/** `<root>/agy-headless.state`. */
export function agyHeadlessStatePath(): string {
  return path.join(lockRoot(), `${AGY_HEADLESS_LOCK_NAME}.state`);
}

/**
 * Take `agy-headless` without waiting. Arguments are not read: the root is the
 * environment's. The core's warnings are handed back (not printed), so the caller's
 * first stderr line stays its own.
 */
export function acquireAgyHeadlessLock(): AgyHeadlessLock {
  const warnings: string[] = [];
  const result = core.acquireMachineLockSync(AGY_HEADLESS_LOCK_NAME, {
    root: lockRoot(),
    timeoutMs: 0,
    warn: (line: string) => {
      warnings.push(line);
    },
  }) as {
    acquired: boolean;
    heldBy: string | null;
    unknown?: unknown;
    release: () => string;
  };
  if (!result.acquired) {
    return { acquired: false, heldBy: result.heldBy ?? null, unknown: result.unknown !== undefined, warnings };
  }
  let released = false;
  return {
    acquired: true,
    warnings,
    release: () => {
      if (released) return;
      released = true;
      try {
        result.release();
      } catch (error) {
        warnings.push(`agy-headless release failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}

/** What the state file says. */
export type AgyHeadlessStateRead =
  | { kind: 'none' }
  | { kind: 'record'; state: AgyHeadlessState; text: string }
  | { kind: 'unreadable'; reason: string };

const STATE_FIELDS = ['childPid', 'childStartedAt', 'startedAt', 'endedAt'] as const;

/** Read the state file. ENOENT is "no record"; anything that is not a valid record is unreadable. */
export function readAgyHeadlessState(): AgyHeadlessStateRead {
  let text: string;
  try {
    text = fs.readFileSync(agyHeadlessStatePath(), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'none' };
    return { kind: 'unreadable', reason: `cannot read it (${code ?? 'unknown error'})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unreadable', reason: 'it is not JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'unreadable', reason: 'it is not a JSON object' };
  }
  const record = parsed as Record<string, unknown>;
  const state: AgyHeadlessState = {};
  for (const field of STATE_FIELDS) {
    const value = record[field];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { kind: 'unreadable', reason: `${field} is not a number` };
    }
    state[field] = value;
  }
  return { kind: 'record', state, text };
}

/** Write the state file whole (a temporary file renamed over it). */
export function writeAgyHeadlessState(state: AgyHeadlessState): void {
  const file = agyHeadlessStatePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * {@link writeAgyHeadlessState}, answering the failure instead of throwing: null when
 * written, else why not (the caller says it on stderr; the run itself is not undone).
 */
export function tryWriteAgyHeadlessState(state: AgyHeadlessState): string | null {
  try {
    writeAgyHeadlessState(state);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** When `pid` started (epoch ms, from `ps`), or null when it cannot be told. */
export function processStartedAt(pid: number): number | null {
  return core.processStartMs(pid) as number | null;
}

/**
 * Whether the recorded agy is still running: its pid is alive and started when the
 * record says (a different start is another process that reused the pid). A live pid
 * whose start cannot be read is taken as running (unknown never frees the seat).
 */
export function recordedChildRunning(state: AgyHeadlessState): boolean {
  const pid = state.childPid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  if (!core.pidAlive(pid)) return false;
  if (typeof state.childStartedAt !== 'number') return true;
  const started = processStartedAt(pid);
  if (started === null) return true;
  return Math.abs(started - state.childStartedAt) <= START_MATCH_SLACK_MS;
}

/** Whether `dir` is a directory here (the worktree path the server answered). */
export function isDirectoryHere(dir: string): boolean {
  try {
    return path.isAbsolute(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
