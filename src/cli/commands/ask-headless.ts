/**
 * `commandmate ask <worktree-id> "<request>" --instance <antigravity> --headless`
 * (Issue #4698, design-4698-v4 §1・§11・§12).
 *
 * The one way an AI may hand agy a request: this CLI process starts `agy -p <request>`
 * itself, once, in the worktree, and prints the answer. No HTTP route starts it and
 * nothing is typed into a tmux session; the server is only read (who the instance is,
 * where the worktree is). In order, stopping at the first refusal:
 *
 *   1. the arguments (exit 2): a flag `--headless` does not combine with (`--agent`,
 *      `--async`, `--reply-to`, `--allow-relay-chain`), an empty message, one that
 *      starts with `-`, one over 10000 characters (never cut);
 *   2. the target (exit 2): the instance must be antigravity and the worktree's path a
 *      directory here (two read-only GETs);
 *   3. the tool policy's headless column (exit 33 `TOOL_POLICY_DENIED`): only from a
 *      terminal, a CommandMate session or an AI agent. The usage declaration is not read
 *      (§12 Q5): every caller is judged as `personal`;
 *   4. the seat (exit 35 `HEADLESS_BUSY`): the machine lock `agy-headless`, taken without
 *      waiting, and the agy an earlier run recorded (§11-2);
 *   5. the interval (exit 35 `HEADLESS_COOLDOWN`): 60 s from the later of the last
 *      run's start and end (§11-3);
 *   6. the run: exit 0 with agy's answer (empty is still 0), 36 `HEADLESS_FAILED` when
 *      agy exits non-zero or cannot be started, 124 on `--timeout`.
 *
 * A refusal starts nothing, keeps no lock and leaves the state file as it was (I11).
 * The first stderr line is always this command's own (`Error [CODE]: …`); the usage
 * notice and the client's warnings follow it.
 *
 * @module cli/commands/ask-headless
 */

import { constants as osConstants } from 'node:os';
import { ExitCode, HeadlessExitCode, ToolPolicyExitCode, WaitExitCode } from '../types';
import { ApiClient, isValidWorktreeId } from '../utils/api-client';
import { handleCommandError } from '../utils/command-helpers';
import { resolveCommandTarget } from './command-target';
import { INSTANCE_SELECTOR_ERROR, isInstanceSelector } from './instances';
import { noteAntigravityNotice } from '../utils/antigravity-notice';
import { resolveSendOrigin } from '../utils/send-origin';
import {
  AGY_HEADLESS_MIN_INTERVAL_MS,
  ANTIGRAVITY_TERMS_CHECKED_AT,
  decideHeadlessToolPolicy,
  formatToolPolicyDenial,
  TOOL_POLICY_DENIED,
  type ToolPolicyDecision,
} from '../../lib/tool-policy/policy';
import {
  acquireAgyHeadlessLock,
  agyHeadlessStatePath,
  isDirectoryHere,
  processStartedAt,
  readAgyHeadlessState,
  recordedChildRunning,
  tryWriteAgyHeadlessState,
  type AgyHeadlessState,
} from '../../lib/antigravity/headless-lock';
import {
  AGY_HEADLESS_MAX_MESSAGE_LENGTH,
  lastLines,
  printableOutput,
  startAgyHeadless,
  type AgyHeadlessResult,
} from '../../lib/antigravity/headless-run';

/** stderr code: the seat is taken. */
export const HEADLESS_BUSY = 'HEADLESS_BUSY';
/** stderr code: the last run was less than 60 s ago. */
export const HEADLESS_COOLDOWN = 'HEADLESS_COOLDOWN';
/** stderr code: agy ran and failed, or could not be started. */
export const HEADLESS_FAILED = 'HEADLESS_FAILED';

/** The tool `--headless` drives. */
const HEADLESS_TOOL = 'antigravity';

/** The `ask` options `--headless` reads. */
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
}

/** `ask`'s flags `--headless` does not combine with (§11-7). */
const INCOMPATIBLE: ReadonlyArray<readonly [keyof HeadlessAskOptions, string]> = [
  ['agent', '--agent'],
  ['async', '--async'],
  ['replyTo', '--reply-to'],
  ['allowRelayChain', '--allow-relay-chain'],
];

/** The line for a message that starts with `-` (agy would read it as a flag). */
export const HEADLESS_DASH_MESSAGE_ERROR =
  'Error: --headless: the message must not start with "-" (agy would read it as an option). Nothing was started.';

/**
 * Whether commander's parse stopped on a headless ask whose message starts with `-`:
 * the message is then taken for an unknown option. `args` is the command's
 * `[worktree-id, message, …]` as commander split it; `headless` whether `--headless`
 * was parsed already (it may also be among the unparsed words after the message).
 */
export function isHeadlessDashMessage(args: readonly string[], headless: boolean): boolean {
  const message = args[1];
  return (headless || args.includes('--headless')) && typeof message === 'string' && message.startsWith('-');
}

/** What the run prints as its own lines, before anything held. */
interface Output {
  /** Lines held until this command's first line is out (the usage notice, the client's warnings). */
  held: string[];
}

function flushHeld(out: Output): void {
  for (const line of out.held.splice(0)) console.error(line);
}

/** Print `lines` on stderr, then what was held, and exit `code`. */
function finish(out: Output, code: number, lines: readonly string[], json?: unknown): void {
  for (const line of lines) console.error(line);
  flushHeld(out);
  if (json !== undefined) console.log(JSON.stringify(json, null, 2));
  process.exit(code);
}

/** An argument error: exit 2, nothing asked of the server. */
function argumentError(out: Output, line: string): void {
  finish(out, ExitCode.CONFIG_ERROR, [line]);
}

/** The argument checks of §1-1 / §11-7 / §11-9. Returns false once it has exited. */
function checkArguments(out: Output, worktreeId: string, message: string, options: HeadlessAskOptions): boolean {
  const combined = INCOMPATIBLE.filter(([key]) => options[key] !== undefined && options[key] !== false).map(([, flag]) => flag);
  if (combined.length > 0) {
    argumentError(out, `Error: --headless cannot be combined with ${combined.join(', ')}. Nothing was started.`);
    return false;
  }
  if (!isValidWorktreeId(worktreeId)) {
    argumentError(out, 'Error: Invalid worktree ID format.');
    return false;
  }
  if (!options.instance) {
    argumentError(out, 'Error: --headless needs --instance <antigravity instance>. Nothing was started.');
    return false;
  }
  if (!isInstanceSelector(options.instance)) {
    argumentError(out, INSTANCE_SELECTOR_ERROR);
    return false;
  }
  if (message.trim() === '') {
    argumentError(out, 'Error: Message cannot be empty.');
    return false;
  }
  if (message.startsWith('-')) {
    argumentError(out, HEADLESS_DASH_MESSAGE_ERROR);
    return false;
  }
  if (message.length > AGY_HEADLESS_MAX_MESSAGE_LENGTH) {
    argumentError(
      out,
      `Error: --headless: the message is ${message.length} characters; the most is ${AGY_HEADLESS_MAX_MESSAGE_LENGTH}. It is not cut. Nothing was started.`,
    );
    return false;
  }
  return true;
}

/** The refusal of the headless policy: exit 33. */
function reportHeadlessDenial(
  out: Output,
  decision: Exclude<ToolPolicyDecision, { allowed: true }>,
  target: { worktreeId: string; instanceId: string | undefined; json?: boolean },
): void {
  const sentence = formatToolPolicyDenial(decision, 'en').split('\n')[0];
  const lines = [
    `Error [${TOOL_POLICY_DENIED}]: ${sentence}`,
    `Terms: ${decision.links.terms}  FAQ: ${decision.links.faq}  (as of ${ANTIGRAVITY_TERMS_CHECKED_AT}; not legal advice)`,
    `ask --headless runs agy only for a person in a terminal, a CommandMate session or an AI agent; the usage declaration is not read on this path. `
      + `Nothing was started. Refused: tool=${decision.tool} operation=${decision.operation} origin=${decision.origin}. Asking again is refused the same way.`,
  ];
  finish(out, ToolPolicyExitCode.DENIED, lines, target.json
    ? {
        worktreeId: target.worktreeId,
        instanceId: target.instanceId ?? null,
        cliToolId: decision.tool,
        headless: true,
        started: false,
        refusal: {
          code: decision.code,
          reason: decision.reason,
          operation: decision.operation,
          origin: decision.origin,
          message: sentence,
          links: decision.links,
        },
      }
    : undefined);
}

/** A seat or interval refusal: exit 35. */
function notStarted(
  out: Output,
  code: typeof HEADLESS_BUSY | typeof HEADLESS_COOLDOWN,
  sentence: string,
  target: { worktreeId: string; instanceId: string | undefined; json?: boolean },
  warnings: readonly string[] = [],
): void {
  out.held.unshift(...warnings);
  finish(
    out,
    HeadlessExitCode.NOT_STARTED,
    [`Error [${code}]: ${sentence} Nothing was started. Do not retry in a loop: wait, and keep runs at least ${AGY_HEADLESS_MIN_INTERVAL_MS / 1000} s apart.`],
    target.json
      ? { worktreeId: target.worktreeId, instanceId: target.instanceId ?? null, cliToolId: HEADLESS_TOOL, headless: true, started: false, code }
      : undefined,
  );
}

/** The seat's verdict once the lock is held: null when agy may start. */
function seatRefusal(now: number): { code: typeof HEADLESS_BUSY | typeof HEADLESS_COOLDOWN; sentence: string } | null {
  const read = readAgyHeadlessState();
  if (read.kind === 'unreadable') {
    return {
      code: HEADLESS_BUSY,
      sentence: `The state file ${agyHeadlessStatePath()} cannot be trusted (${read.reason}); a person should look at it and remove it.`,
    };
  }
  if (read.kind === 'none') return null;
  const state = read.state;
  if (recordedChildRunning(state)) {
    return {
      code: HEADLESS_BUSY,
      sentence: `The agy an earlier headless run started (pid ${state.childPid}) is still running.`,
    };
  }
  const times = [state.startedAt, state.endedAt].filter((value): value is number => typeof value === 'number');
  if (times.length === 0) return null;
  const last = Math.max(...times);
  const since = now - last;
  if (since >= AGY_HEADLESS_MIN_INTERVAL_MS) return null;
  if (since < 0) {
    const ahead = Math.ceil(-since / 1000);
    return {
      code: HEADLESS_COOLDOWN,
      sentence: ahead * 1000 > AGY_HEADLESS_MIN_INTERVAL_MS
        ? `The state file ${agyHeadlessStatePath()} records a run ${ahead} s in the future: the record is broken (or the clock stepped back); a person should remove it.`
        : `The state file ${agyHeadlessStatePath()} records a run ${ahead} s in the future (the clock stepped back?).`,
    };
  }
  return {
    code: HEADLESS_COOLDOWN,
    sentence: `The last headless agy run on this machine was ${Math.floor(since / 1000)} s ago; wait ${Math.ceil((AGY_HEADLESS_MIN_INTERVAL_MS - since) / 1000)} s more.`,
  };
}

/** The signals whose arrival stops agy and its group (§11-6). */
const STOP_SIGNALS: readonly NodeJS.Signals[] = ['SIGHUP', 'SIGINT', 'SIGTERM'];

/**
 * Run agy with the lock held: write the state, wait, write the end, release. Every way
 * out of here has released the lock and removed the handlers it added.
 */
async function runWithSeat(
  message: string,
  cwd: string,
  timeoutMs: number,
  release: () => void,
): Promise<{ result: AgyHeadlessResult; interrupted: NodeJS.Signals | null; notes: string[] }> {
  const notes: string[] = [];
  let interrupted: NodeJS.Signals | null = null;
  const startedAt = Date.now();
  const run = startAgyHeadless(message, { cwd, timeoutMs });
  const onSignal = (signal: NodeJS.Signals): void => {
    interrupted = interrupted ?? signal;
    run.stop('SIGTERM');
  };
  const onExit = (): void => run.stop('SIGTERM');
  const added: [string, (...args: never[]) => void][] = [];
  try {
    if (typeof run.pid === 'number') {
      for (const signal of STOP_SIGNALS) {
        process.on(signal, onSignal);
        added.push([signal, onSignal]);
      }
      process.on('exit', onExit);
      added.push(['exit', onExit]);
      const failed = tryWriteAgyHeadlessState({ childPid: run.pid, childStartedAt: processStartedAt(run.pid) ?? startedAt, startedAt });
      if (failed !== null) notes.push(`Warning: the state file could not be written (${failed}).`);
    }
    const result = await run.done;
    if (result.end !== 'spawn-failed') {
      const ended: AgyHeadlessState = { startedAt, endedAt: Math.max(Date.now(), startedAt) };
      const failed = tryWriteAgyHeadlessState(ended);
      if (failed !== null) notes.push(`Warning: the end of the run could not be recorded (${failed}).`);
    }
    return { result, interrupted, notes };
  } finally {
    for (const [event, handler] of added) process.removeListener(event, handler as (...args: unknown[]) => void);
    release();
  }
}

/** The exit code of a signal (128 + its number). */
function signalExitCode(signal: NodeJS.Signals): number {
  const number = (osConstants.signals as Record<string, number | undefined>)[signal];
  return 128 + (typeof number === 'number' ? number : 15);
}

/** Print agy's answer and exit with the run's code. */
function reportRun(
  out: Output,
  run: { result: AgyHeadlessResult; interrupted: NodeJS.Signals | null; notes: string[] },
  target: { worktreeId: string; instanceId: string | undefined; json?: boolean },
  timeoutSeconds: number,
): void {
  const { result } = run;
  const printed = printableOutput(result.stdout);
  const lines: string[] = [];
  let code: number = ExitCode.SUCCESS;
  if (run.interrupted) {
    code = signalExitCode(run.interrupted);
    lines.push(`Error [${HEADLESS_FAILED}]: interrupted by ${run.interrupted}; agy and its process group were stopped.`);
  } else if (result.end === 'timed-out') {
    code = WaitExitCode.TIMEOUT;
    lines.push(`Timeout: agy did not finish within ${timeoutSeconds}s; it was stopped with its process group. Its answer may be partial.`);
  } else if (result.end === 'spawn-failed') {
    code = HeadlessExitCode.FAILED;
    lines.push(`Error [${HEADLESS_FAILED}]: agy could not be started (${result.error ?? 'unknown error'}); is agy on PATH? Nothing ran.`);
  } else if (result.end === 'output-limit') {
    code = HeadlessExitCode.FAILED;
    lines.push(`Error [${HEADLESS_FAILED}]: agy wrote more output than can be held; it was stopped.`);
  } else if (result.end === 'signaled') {
    code = HeadlessExitCode.FAILED;
    lines.push(`Error [${HEADLESS_FAILED}]: agy was stopped by ${result.signal ?? 'a signal'}.`);
  } else if (result.exitCode !== 0) {
    code = HeadlessExitCode.FAILED;
    lines.push(`Error [${HEADLESS_FAILED}]: agy exited with code ${result.exitCode ?? 'unknown'}. Its answer, if any, is on stdout.`);
  }
  const tail = lastLines(result.stderr);
  if (tail.length > 0) lines.push(...tail);
  if (printed.truncated) lines.push('Note: agy\'s answer was cut at 100 KB.');
  lines.push(...run.notes);
  for (const line of lines) console.error(line);
  flushHeld(out);

  if (target.json) {
    console.log(JSON.stringify({
      worktreeId: target.worktreeId,
      instanceId: target.instanceId ?? null,
      cliToolId: HEADLESS_TOOL,
      headless: true,
      output: printed.output,
      exitCode: result.exitCode,
    }, null, 2));
  } else if (printed.output !== '') {
    process.stdout.write(printed.output.endsWith('\n') ? printed.output : `${printed.output}\n`);
  }
  process.exit(code);
}

/**
 * The `--headless` branch of `ask`. Always ends in `process.exit` (a mocked one that
 * returns ends it too: every exit is followed by a return).
 */
export async function runHeadlessAsk(
  worktreeId: string,
  message: string,
  options: HeadlessAskOptions,
  context: { startedAt: number; parseTimeout: (raw: string | undefined) => number },
): Promise<void> {
  const out: Output = { held: [] };
  try {
    if (!checkArguments(out, worktreeId, message, options)) return;
    const timeoutSeconds = context.parseTimeout(options.timeout);
    const deadlineAt = context.startedAt + timeoutSeconds * 1000;
    const client = new ApiClient({ token: options.token, onWarning: (line) => out.held.push(line) });

    // 2. The target: read-only GETs, bounded by --timeout.
    const reader = client.withDeadline(deadlineAt);
    const { agent, instanceId } = await resolveCommandTarget(reader, worktreeId, options.instance, undefined);
    const target = { worktreeId, instanceId, json: options.json };
    if (agent !== HEADLESS_TOOL) {
      argumentError(out, `Error: --headless drives antigravity only; instance '${instanceId ?? options.instance}' is ${agent ?? 'unknown'}. Nothing was started.`);
      return;
    }
    noteAntigravityNotice(agent, (line) => out.held.push(line));
    // The worktree's directory (`path` of GET /api/worktrees/:id; not in the CLI's response type).
    const worktree = await reader.get<{ path?: unknown }>(`/api/worktrees/${encodeURIComponent(worktreeId)}`);
    const cwd = typeof worktree?.path === 'string' ? worktree.path : '';
    if (!isDirectoryHere(cwd)) {
      argumentError(out, `Error: --headless: the worktree's path (${cwd || 'none'}) is not a directory on this machine. Nothing was started.`);
      return;
    }

    // 3. The headless column of the tool policy; the declaration is not read.
    const origin = resolveSendOrigin().origin;
    const decision = decideHeadlessToolPolicy({ tool: HEADLESS_TOOL, operation: 'ask', origin });
    if (!decision.allowed) {
      reportHeadlessDenial(out, decision, target);
      return;
    }

    // 4. The seat, without waiting.
    const lock = acquireAgyHeadlessLock();
    if (!lock.acquired) {
      notStarted(
        out,
        HEADLESS_BUSY,
        lock.unknown
          ? 'The seat of headless agy runs on this machine could not be read.'
          : `Another headless agy run holds the seat on this machine${lock.heldBy ? ` (${lock.heldBy})` : ''}.`,
        target,
        lock.warnings,
      );
      return;
    }

    // 5. The recorded agy and the interval, read with the lock held.
    let refusal: ReturnType<typeof seatRefusal>;
    try {
      refusal = seatRefusal(Date.now());
    } catch (error) {
      lock.release();
      throw error;
    }
    if (refusal) {
      lock.release();
      notStarted(out, refusal.code, refusal.sentence, target, lock.warnings);
      return;
    }

    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      lock.release();
      finish(out, WaitExitCode.TIMEOUT, [`Timeout: ${timeoutSeconds}s ran out before agy was started. Nothing was started.`]);
      return;
    }

    // 6. The run.
    out.held.unshift(...lock.warnings);
    const run = await runWithSeat(message, cwd, remaining, lock.release);
    reportRun(out, run, target, timeoutSeconds);
  } catch (error) {
    flushHeld(out);
    handleCommandError(error);
  }
}
