/**
 * `ask --headless` (Issue #4698, design-4698-lite §1・§2): this CLI process starts the
 * official `agy -p <request> --output-format json` itself, once, in the worktree's
 * directory. Nothing is typed into a tmux session and no send or state API is called:
 * the server is only read, for the target and the worktree list. In order, stopping at
 * the first refusal: the arguments (2) and the tool policy's `ask-headless`, judged as
 * `personal` (PM Q1; 33), both before any request; the target (2: an antigravity
 * instance the roster or its name gives, and the path from
 * `GET /api/worktrees?includeStatus=0`, bounded by `--timeout`); the machine lock (35, or
 * 1 when it cannot be read or taken, with a line on what to check — ls -la for a permission
 * reason (#4723) or a root that is not a directory (#4683)); the run
 * (0 / 1 / 124 / 128+n; 1 whenever agy's group could not be seen gone, review r2 R1). The lock is released before any exit, and the exit waits for
 * stdout and stderr to be written out (K3).
 *
 * @module cli/commands/ask-headless
 */

import path from 'node:path';
import { ExitCode, HeadlessExitCode, WaitExitCode } from '../types';
import { makeObserver } from '../../lib/verification/machine-lock-sync-core.generated';
import type { WorktreeListResponse } from '../types/api-responses';
import { ApiClient, ApiError, isValidWorktreeId } from '../utils/api-client';
import { handleCommandError } from '../utils/command-helpers';
import { INSTANCE_SELECTOR_ERROR, isInstanceSelector } from './instances';
import { resolveSessionTarget, type CliSessionTarget } from '../utils/session-target';
import { noteAntigravityNotice } from '../utils/antigravity-notice';
import { resolveSendOrigin } from '../utils/send-origin';
import { ToolPolicyDeniedError, reportToolPolicyDenial } from '../utils/tool-policy-failure';
import {
  TOOL_POLICY_DENIED,
  TOOL_POLICY_DENIED_MESSAGE,
  decideToolPolicy,
} from '../../lib/tool-policy/policy';
import {
  AGY_HEADLESS_LOCK_NAME,
  AGY_HEADLESS_MAX_MESSAGE_LENGTH,
  AGY_HEADLESS_MODES,
  agyHeadlessLockRoot,
  attemptAgyHeadlessLock,
  buildAgyHeadlessArgs,
  isAgyHeadlessLockPermissionCode,
  lastLines,
  parseAgyHeadlessOutput,
  runAgyHeadless,
  type AgyHeadlessAnswer,
  type AgyHeadlessMode,
  type AgyHeadlessRun,
} from '../utils/agy-headless-run';

/** The tool `--headless` drives. */
const HEADLESS_TOOL = 'antigravity';

/** Default `--timeout`, in seconds (the same as `ask`'s). */
const DEFAULT_HEADLESS_TIMEOUT_SECONDS = 1800;

/** Longest `--timeout`, in seconds (a day; a timer past 2^31 ms would fire at once). */
const MAX_HEADLESS_TIMEOUT_SECONDS = 86_400;

/** agy failed, its answer could not be read, or the lock could not be (PM Q5: never agy's own code, which may be 124 / 33 …). */
const AGY_FAILED_EXIT = 1;

/** The resolve-target 409 for an alias two roster rows answer to (as `resolveInstanceTarget` reads it). */
const AMBIGUOUS_INSTANCE_ALIAS_CODE = 'ambiguous_instance_alias';

/** Exit code of a CLI ended by a signal: 128 + its number. */
const SIGNAL_EXITS: Readonly<Record<string, number>> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

/** Errno codes that say the lock root is not a directory (or cannot be made under a non-directory). */
const LOCK_ROOT_NOT_DIRECTORY_CODES: ReadonlySet<string> = new Set(['EEXIST', 'ENOTDIR']);

/**
 * Whether the lock `agy-headless` could not be read or taken because its root is not a directory
 * (#4683). The path must be the root itself: an EEXIST at the queue is another matter and keeps
 * the report line.
 */
function isLockRootNotDirectory(code: string | null, unreadable: string): code is 'EEXIST' | 'ENOTDIR' {
  if (code === null || !LOCK_ROOT_NOT_DIRECTORY_CODES.has(code)) return false;
  return unreadable === `${code} at ${agyHeadlessLockRoot()}`;
}

/** The first path at or above `root` that exists and is not a directory; `lstat` failures are skipped. */
function firstNonDirectoryAtOrAbove(root: string): string | null {
  const observer = makeObserver();
  let current = path.resolve(root);
  for (;;) {
    const seen = observer.lstat('ask-headless-lock-root', current);
    if (seen.state === 'dir') return null;
    if (seen.state === 'other') return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * The second line when the lock root is not a directory (#4683): EEXIST is the root itself (a
 * file); ENOTDIR names the first ancestor that is not a directory, or says one of the parents is
 * when none can be found. Reads only: never throws.
 */
function lockRootNotDirectoryLine(code: 'EEXIST' | 'ENOTDIR', root: string): string {
  if (code === 'EEXIST') return `${root} is not a directory: move it aside (ls -la ${root}), then ask again.`;
  const blocker = firstNonDirectoryAtOrAbove(root);
  if (blocker !== null) {
    return `${blocker} is not a directory, so ${root} cannot be made: move it aside or set CM_VERIFY_LOCK_ROOT to a directory, then ask again.`;
  }
  return `One of the parents of ${root} is not a directory: move it aside or set CM_VERIFY_LOCK_ROOT to a directory, then ask again.`;
}

/** The `ask` options the headless path reads. */
export interface HeadlessAskOptions {
  instance?: string;
  agent?: string;
  timeout?: string;
  json?: boolean;
  token?: string;
  async?: boolean;
  replyTo?: string;
  allowRelayChain?: boolean;
  headless?: boolean;
  mode?: string;
  conversation?: string;
}

/** Whether the options ask for the headless path (`--mode` / `--conversation` alone too, to refuse them). */
export function isHeadlessAsk(options: HeadlessAskOptions): boolean {
  return options.headless === true || options.mode !== undefined || options.conversation !== undefined;
}

/** `ask`'s flags `--headless` does not combine with. */
const INCOMPATIBLE: ReadonlyArray<readonly [keyof HeadlessAskOptions, string]> = [
  ['agent', '--agent'],
  ['async', '--async'],
  ['replyTo', '--reply-to'],
  ['allowRelayChain', '--allow-relay-chain'],
];

/**
 * Exit once stdout and stderr have handed everything to the OS: `process.exit` does not
 * wait for a pipe, and a long answer was cut (review K3). A mocked exit returns.
 */
async function exitFlushed(code: number): Promise<void> {
  for (const stream of [process.stdout, process.stderr]) {
    while (stream.writableLength > 0 && !stream.destroyed) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  process.exit(code);
}

/** Exit 2 with one line. */
function argumentError(line: string): Promise<void> {
  console.error(line);
  return exitFlushed(ExitCode.CONFIG_ERROR);
}

const ARGS_END = 'Nothing was started.';

/** The argument checks: the parsed values, or the line of the first one that fails (exit 2). */
function checkArguments(
  worktreeId: string,
  message: string,
  options: HeadlessAskOptions,
): { timeoutSeconds: number; mode?: AgyHeadlessMode } | string {
  if (!options.headless) return `Error: --mode and --conversation require --headless. ${ARGS_END}`;
  const combined = INCOMPATIBLE.filter(([key]) => options[key] !== undefined && options[key] !== false).map(([, flag]) => flag);
  if (combined.length > 0) return `Error: --headless cannot be combined with ${combined.join(', ')}. ${ARGS_END}`;
  if (!isValidWorktreeId(worktreeId)) return 'Error: Invalid worktree ID format.';
  if (!options.instance) return `Error: --headless needs --instance <antigravity instance>. ${ARGS_END}`;
  if (!isInstanceSelector(options.instance)) return INSTANCE_SELECTOR_ERROR;
  if (message.trim() === '') return 'Error: Message cannot be empty.';
  if (message.startsWith('-')) {
    return `Error: --headless: the message must not start with "-" (agy would read it as an option). ${ARGS_END}`;
  }
  if (message.length > AGY_HEADLESS_MAX_MESSAGE_LENGTH) {
    return `Error: --headless: the message is ${message.length} characters; the most is ${AGY_HEADLESS_MAX_MESSAGE_LENGTH}. It is not cut. ${ARGS_END}`;
  }
  if (options.mode === 'auto') return `Error: --mode auto is not usable on this account; use plan or accept-edits. ${ARGS_END}`;
  if (options.mode !== undefined && !(AGY_HEADLESS_MODES as readonly string[]).includes(options.mode)) {
    return `Error: --mode must be one of: ${AGY_HEADLESS_MODES.join(', ')}. ${ARGS_END}`;
  }
  if (options.conversation !== undefined && (options.conversation.trim() === '' || options.conversation.startsWith('-'))) {
    return `Error: --conversation must be a conversation id that does not start with "-". ${ARGS_END}`;
  }
  const timeoutSeconds = options.timeout === undefined ? DEFAULT_HEADLESS_TIMEOUT_SECONDS : Number(options.timeout);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_HEADLESS_TIMEOUT_SECONDS) {
    return `Error: --timeout must be a whole number of seconds from 1 to ${MAX_HEADLESS_TIMEOUT_SECONDS}. ${ARGS_END}`;
  }
  return { timeoutSeconds, mode: options.mode as AgyHeadlessMode | undefined };
}

/**
 * The tool policy for `ask-headless`, judged as `personal` whatever the caller's
 * environment declares (PM Q1). Exit 33 before any request when refused.
 */
function checkFence(worktreeId: string, options: HeadlessAskOptions): boolean {
  const { origin } = resolveSendOrigin();
  const decision = decideToolPolicy({ tool: HEADLESS_TOOL, operation: 'ask-headless', origin, declaration: 'personal' });
  if (decision.allowed) return true;
  const policy = {
    tool: decision.tool,
    operation: decision.operation,
    origin: decision.origin,
    reason: decision.reason,
    declaration: decision.declaration,
    links: decision.links,
    // The shared way out (the server's usage declaration) does not apply here.
    unlock: 'ask --headless is refused from this origin whatever the usage declaration: '
      + 'run it from a terminal or an AI session (a CommandMate session, Claude Code), never from a Schedule run.',
  };
  const error = new ToolPolicyDeniedError(
    TOOL_POLICY_DENIED,
    policy,
    // No request was made: the CLI refused it itself.
    0,
    { error: TOOL_POLICY_DENIED_MESSAGE, code: TOOL_POLICY_DENIED, policy },
  );
  reportToolPolicyDenial(error, {
    worktreeId,
    json: options.json,
    target: { instanceId: options.instance ?? null, cliToolId: HEADLESS_TOOL },
  });
  return false;
}

/**
 * The worktree's directory, from the status-free list. The list holds current ids only, so
 * a historical id is first turned into the current one by the read-only `cli-reference`
 * (review K6; `resolve-target` does not echo it). Null when the server does not name it.
 */
async function readWorktreePath(client: ApiClient, worktreeId: string): Promise<string | null> {
  const list = await client.get<WorktreeListResponse>('/api/worktrees?includeStatus=0');
  const rowOf = (id: string) => (list.worktrees ?? []).find((worktree) => worktree.id === id);
  const row = rowOf(worktreeId)
    ?? rowOf((await client.get<{ worktreeId: string }>(`/api/worktrees/${worktreeId}/cli-reference`)).worktreeId);
  return typeof row?.path === 'string' && row.path !== '' ? row.path : null;
}

/**
 * Whether the target is an antigravity instance the caller named: a roster row (id or
 * alias) or the primary `antigravity`. Not the worktree's default tool standing in for an
 * id nobody registered (review K5).
 */
function namesAgy(target: CliSessionTarget | null): boolean {
  return target?.cliToolId === HEADLESS_TOOL && target.resolvedBy !== 'worktree-default' && target.resolvedBy !== 'fallback';
}

/** Print the run's answer and exit. Called once the lock's release was tried (`lockReleased`: it said `released`). */
async function report(run: AgyHeadlessRun, timeoutSeconds: number, json: boolean | undefined, lockReleased: boolean): Promise<void> {
  const answer: AgyHeadlessAnswer | null = run.spawnError ? null : parseAgyHeadlessOutput(run.stdout);
  // The first that holds. "Stopped" (and 0 / 124 / 128+n) only once the group was seen gone
  // (review r2 R1); a run never started had no group, so it says neither.
  const failures: ReadonlyArray<readonly [unknown, () => string[], number]> = [
    [run.spawnError, () => [`Error: agy could not be started: ${run.spawnError?.message}`], AGY_FAILED_EXIT],
    [!run.groupGone, () => [
      `Error: could not stop agy's process group (pgid ${run.pgid}): it was still there after SIGTERM and SIGKILL. `
      + `${lockReleased ? 'The lock is released' : 'The lock was not released: the next ask --headless tries to recover it and exits 1 if it cannot read it'}; before the next one, check that the `
      + `rows of PGID ${run.pgid} in ps -A -o pid,pgid,command are still agy (a PGID can be reused), then end them (kill -KILL -${run.pgid}).`,
    ], AGY_FAILED_EXIT],
    [run.interrupted, () => [`Error: interrupted by ${run.interrupted}; agy's process group was stopped.`], SIGNAL_EXITS[run.interrupted ?? ''] ?? ExitCode.UNEXPECTED_ERROR],
    [run.timedOut, () => [`Timeout: agy did not finish within ${timeoutSeconds}s; its process group was stopped.`], WaitExitCode.TIMEOUT],
    [run.overflow, () => ['Error: agy wrote more output than ask --headless keeps; its process group was stopped.'], AGY_FAILED_EXIT],
    [run.exitCode !== 0, () => [
      `Error: agy exited with ${run.exitCode === null ? `signal ${run.signal ?? 'unknown'}` : `code ${run.exitCode}`}.`,
      ...lastLines(run.stderr).filter((line) => line !== ''),
    ], AGY_FAILED_EXIT],
    [answer === null, () => ['Error: could not read the JSON agy printed. The last lines of its stdout:', ...lastLines(run.stdout)], AGY_FAILED_EXIT],
  ];
  const failure = failures.find(([holds]) => Boolean(holds));
  if (failure) {
    for (const line of failure[1]()) console.error(line);
  } else if (answer) {
    if (answer.status !== null && answer.status !== 'SUCCESS') console.error(`Warning: agy reported status ${answer.status}.`);
    if (answer.conversationId !== null) console.error(`conversation: ${answer.conversationId}`);
  }
  if (json) {
    console.log(JSON.stringify({
      response: answer?.response ?? null,
      conversationId: answer?.conversationId ?? null,
      exitCode: run.exitCode,
    }, null, 2));
  } else if (!failure) {
    console.log(answer?.response);
  }
  await exitFlushed(failure?.[2] ?? ExitCode.SUCCESS);
}

/** `ask --headless` (and `ask --mode` / `--conversation`, which it refuses without `--headless`). */
export async function runHeadlessAsk(worktreeId: string, message: string, options: HeadlessAskOptions): Promise<void> {
  // `--timeout` counts from here, the reads included (as `ask`'s does).
  const commandStartedAt = Date.now();
  const checked = checkArguments(worktreeId, message, options);
  if (typeof checked === 'string') {
    await argumentError(checked);
    return;
  }
  if (!checkFence(worktreeId, options)) return;

  const client = new ApiClient({ token: options.token });
  const deadlineAt = commandStartedAt + checked.timeoutSeconds * 1000;
  let target: CliSessionTarget | null = null;
  let cwd: string | null = null;
  try {
    // No --agent here, so no conflict to report; the resolved basis is kept (K5).
    target = await resolveSessionTarget(client.withDeadline(deadlineAt), worktreeId, { instanceId: options.instance });
    if (namesAgy(target)) cwd = await readWorktreePath(client.withDeadline(deadlineAt), worktreeId);
  } catch (error) {
    // Review r2 R4: as resolveInstanceTarget, exit 2 with every candidate, never a pick.
    if (error instanceof ApiError && error.apiCode === AMBIGUOUS_INSTANCE_ALIAS_CODE) {
      await argumentError(`Error: ${error.payload?.error ?? `--instance '${options.instance}' is ambiguous.`}`
        + (error.payload?.issues ?? []).map((candidate) => `\n  - ${candidate}`).join(''));
      return;
    }
    handleCommandError(error);
  }
  if (!namesAgy(target)) {
    const what = target?.cliToolId === HEADLESS_TOOL ? 'not a registered antigravity instance' : target?.cliToolId ?? 'not a known tool';
    await argumentError(`Error: --headless runs agy only; --instance ${options.instance} is ${what}. Nothing was started.`);
    return;
  }
  // Issue #4438: the usage notice, once per CLI environment, on stderr.
  noteAntigravityNotice(HEADLESS_TOOL);
  if (cwd === null) {
    await argumentError(`Error: the server did not name the directory of ${worktreeId}. Nothing was started.`);
    return;
  }

  const { lock, code: lockCode } = attemptAgyHeadlessLock();
  if (!lock.acquired) {
    if (lock.unreadable) {
      console.error(`Error: the lock ${AGY_HEADLESS_LOCK_NAME} could not be read (${lock.unreadable}). Nothing was started.`);
      // #4723 review P3-2: ls -la only helps when the reason is a permission (EACCES / EPERM / EROFS).
      if (isAgyHeadlessLockPermissionCode(lockCode)) {
        const root = agyHeadlessLockRoot();
        console.error(`Check that ${root} and what is in it belong to you and are writable (ls -la ${root}), then ask again.`);
      } else if (isLockRootNotDirectory(lockCode, lock.unreadable)) {
        const root = agyHeadlessLockRoot();
        console.error(lockRootNotDirectoryLine(lockCode, root));
      } else {
        console.error('If asking again gives the same error, report the line above with its reason.');
      }
      await exitFlushed(AGY_FAILED_EXIT);
      return;
    }
    console.error(
      `Error [HEADLESS_BUSY]: another ask --headless is running on this machine (lock ${AGY_HEADLESS_LOCK_NAME}`
      + `${lock.heldBy ? `, held by ${lock.heldBy}` : ''}). Nothing was started; ask again once it has ended.`,
    );
    await exitFlushed(HeadlessExitCode.BUSY);
    return;
  }
  let run: AgyHeadlessRun | null = null;
  let lockReleased = false;
  try {
    // The reads may have used up --timeout: then nothing is started (K4).
    const timeoutMs = deadlineAt - Date.now();
    if (timeoutMs > 0) {
      run = await runAgyHeadless({
        cwd,
        args: buildAgyHeadlessArgs(message, { mode: checked.mode, conversation: options.conversation }),
        timeoutMs,
      });
    }
  } finally {
    lockReleased = lock.release();
  }
  if (run === null) {
    console.error(`Timeout: --timeout ${checked.timeoutSeconds}s ran out before agy was started. Nothing was started.`);
    await exitFlushed(WaitExitCode.TIMEOUT);
    return;
  }
  await report(run, checked.timeoutSeconds, options.json, lockReleased);
}
