/**
 * `ask --headless` (Issue #4698, design-4698-lite §1・§2): this CLI process starts the
 * official `agy -p <request> --output-format json` itself, once, in the worktree's
 * directory. Nothing is typed into a tmux session and nothing is written to the server.
 * In order, stopping at the first refusal: the arguments (2) and the tool policy's
 * `ask-headless`, judged as `personal` (PM Q1; 33), both before any request; the target
 * (2: antigravity, and the path from `GET /api/worktrees?includeStatus=0`, bounded by
 * `--timeout`); the machine lock (35); the run (0 / 1 / 124 / 128+n). The lock is
 * released before any exit (a real `process.exit` skips `finally`).
 *
 * @module cli/commands/ask-headless
 */

import { ExitCode, HeadlessExitCode, WaitExitCode } from '../types';
import type { WorktreeListResponse } from '../types/api-responses';
import { ApiClient, isValidWorktreeId } from '../utils/api-client';
import { handleCommandError } from '../utils/command-helpers';
import { INSTANCE_SELECTOR_ERROR, isInstanceSelector } from './instances';
import { resolveCommandTarget } from './command-target';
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
  buildAgyHeadlessArgs,
  lastLines,
  parseAgyHeadlessOutput,
  runAgyHeadless,
  takeAgyHeadlessLock,
  type AgyHeadlessAnswer,
  type AgyHeadlessMode,
  type AgyHeadlessRun,
} from '../utils/agy-headless-run';

/** The tool `--headless` drives. */
const HEADLESS_TOOL = 'antigravity';

/** Default `--timeout`, in seconds (the same as `ask`'s). */
const DEFAULT_HEADLESS_TIMEOUT_SECONDS = 1800;

/** agy ran and failed, or its answer could not be read (PM Q5: never agy's own code, which may be 124 / 33 …). */
const AGY_FAILED_EXIT = 1;

/** Exit code of a CLI ended by a signal: 128 + its number. */
const SIGNAL_EXITS: Readonly<Record<string, number>> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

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

/** Exit 2 with one line. A mocked `process.exit` returns; callers return after it. */
function argumentError(line: string): void {
  console.error(line);
  process.exit(ExitCode.CONFIG_ERROR);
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
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) return 'Error: --timeout must be a positive integer number of seconds.';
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
      + 'run it from a terminal, a CommandMate session or an AI agent, never from a Schedule run.',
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

/** The worktree's directory, from the status-free list. Null when the server does not name it. */
async function readWorktreePath(client: ApiClient, worktreeId: string): Promise<string | null> {
  const list = await client.get<WorktreeListResponse>('/api/worktrees?includeStatus=0');
  const row = (list.worktrees ?? []).find((worktree) => worktree.id === worktreeId);
  return typeof row?.path === 'string' && row.path !== '' ? row.path : null;
}

/** Print the run's answer and exit. Called with the lock released. */
function report(run: AgyHeadlessRun, timeoutSeconds: number, json: boolean | undefined): void {
  const answer: AgyHeadlessAnswer | null = run.spawnError ? null : parseAgyHeadlessOutput(run.stdout);
  const printJson = (): void => {
    if (json) {
      console.log(JSON.stringify({
        response: answer?.response ?? null,
        conversationId: answer?.conversationId ?? null,
        exitCode: run.exitCode,
      }, null, 2));
    }
  };

  if (run.interrupted) {
    console.error(`Error: interrupted by ${run.interrupted}; agy's process group was stopped.`);
    printJson();
    process.exit(SIGNAL_EXITS[run.interrupted] ?? ExitCode.UNEXPECTED_ERROR);
    return;
  }
  if (run.timedOut) {
    console.error(`Timeout: agy did not finish within ${timeoutSeconds}s; its process group was stopped.`);
    printJson();
    process.exit(WaitExitCode.TIMEOUT);
    return;
  }
  if (run.spawnError) {
    console.error(`Error: agy could not be started: ${run.spawnError.message}`);
    printJson();
    process.exit(AGY_FAILED_EXIT);
    return;
  }
  if (run.overflow) {
    console.error('Error: agy wrote more output than ask --headless keeps; its process group was stopped.');
    printJson();
    process.exit(AGY_FAILED_EXIT);
    return;
  }
  if (run.exitCode !== 0) {
    console.error(`Error: agy exited with ${run.exitCode === null ? `signal ${run.signal ?? 'unknown'}` : `code ${run.exitCode}`}.`);
    for (const line of lastLines(run.stderr)) if (line !== '') console.error(line);
    printJson();
    process.exit(AGY_FAILED_EXIT);
    return;
  }
  if (answer === null) {
    console.error('Error: could not read the JSON agy printed. The last lines of its stdout:');
    for (const line of lastLines(run.stdout)) console.error(line);
    printJson();
    process.exit(AGY_FAILED_EXIT);
    return;
  }
  if (answer.status !== null && answer.status !== 'SUCCESS') {
    console.error(`Warning: agy reported status ${answer.status}.`);
  }
  if (answer.conversationId !== null) console.error(`conversation: ${answer.conversationId}`);
  if (json) printJson();
  else console.log(answer.response);
  process.exit(ExitCode.SUCCESS);
}

/** `ask --headless` (and `ask --mode` / `--conversation`, which it refuses without `--headless`). */
export async function runHeadlessAsk(worktreeId: string, message: string, options: HeadlessAskOptions): Promise<void> {
  // `--timeout` counts from here, the reads included (as `ask`'s does).
  const commandStartedAt = Date.now();
  const checked = checkArguments(worktreeId, message, options);
  if (typeof checked === 'string') {
    argumentError(checked);
    return;
  }
  if (!checkFence(worktreeId, options)) return;

  const client = new ApiClient({ token: options.token });
  const deadlineAt = commandStartedAt + checked.timeoutSeconds * 1000;
  let agent: string | undefined;
  let cwd: string | null = null;
  try {
    ({ agent } = await resolveCommandTarget(client.withDeadline(deadlineAt), worktreeId, options.instance, undefined));
    if (agent === HEADLESS_TOOL) cwd = await readWorktreePath(client.withDeadline(deadlineAt), worktreeId);
  } catch (error) {
    handleCommandError(error);
  }
  if (agent !== HEADLESS_TOOL) {
    argumentError(
      `Error: --headless runs agy only; --instance ${options.instance} is ${agent ?? 'not a known tool'}. Nothing was started.`,
    );
    return;
  }
  // Issue #4438: the usage notice, once per CLI environment, on stderr.
  noteAntigravityNotice(agent);
  if (cwd === null) {
    argumentError(`Error: the server did not name the directory of ${worktreeId}. Nothing was started.`);
    return;
  }

  const lock = takeAgyHeadlessLock();
  if (!lock.acquired) {
    console.error(
      `Error [HEADLESS_BUSY]: another ask --headless is running on this machine (lock ${AGY_HEADLESS_LOCK_NAME}`
      + `${lock.heldBy ? `, held by ${lock.heldBy}` : ''}). Nothing was started; ask again once it has ended.`,
    );
    process.exit(HeadlessExitCode.BUSY);
    return;
  }
  let run: AgyHeadlessRun;
  try {
    run = await runAgyHeadless({
      cwd,
      args: buildAgyHeadlessArgs(message, { mode: checked.mode, conversation: options.conversation }),
      timeoutMs: deadlineAt - Date.now(),
    });
  } finally {
    lock.release();
  }
  report(run, checked.timeoutSeconds, options.json);
}
