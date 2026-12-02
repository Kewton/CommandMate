/**
 * `commandmate ask <worktree-id> "<request>" --instance <antigravity> --headless`
 * (Issue #4698, design-4698-v4 §1・§11・§12; rca-4698-ab §1・§2).
 *
 * The one way an AI may hand agy a request: this CLI process starts `agy -p <request>`
 * itself, once, in the worktree, and prints the answer. No HTTP route starts it and
 * nothing is typed into a tmux session; the server is only read, through two reads that
 * observe no session (`resolve-target`, and the worktree list with `?includeStatus=0`:
 * `GET /api/worktrees/:id` probes every instance and may mark a pending prompt answered,
 * rca §2 #3). In order, stopping at the first refusal:
 *
 *   1. the arguments (exit 2): a flag `--headless` does not combine with (`--agent`,
 *      `--async`, `--reply-to`, `--allow-relay-chain`), an empty message, one that
 *      starts with `-`, one over 10000 characters (never cut), `--timeout` over 3600;
 *   2. the target (exit 2): an antigravity instance ON THE ROSTER (or the primary
 *      `antigravity`) — an id the server only resolved by the worktree's default is
 *      refused (rca §2 #8) — whose worktree's path is a directory here;
 *   3. the tool policy's headless column (exit 33 `TOOL_POLICY_DENIED`): only from a
 *      terminal, a CommandMate session or an AI agent. The usage declaration is not read;
 *   4. the seat (exit 35 `HEADLESS_BUSY`): the machine lock `agy-headless`, taken without
 *      waiting. It is held by agy's process group until that group is gone;
 *   5. the interval (exit 35 `HEADLESS_COOLDOWN`): from the state file only — 60 s after
 *      the last run's end; a start without an end counts as running until its limit;
 *   6. the run (`headless-run.ts`): exit 0 with agy's answer, 36 `HEADLESS_FAILED` (agy
 *      exited non-zero, could not be started, wrote too much, was killed, or the seat had
 *      to be kept: its group was not seen gone, the end not recorded, the release refused),
 *      124 on `--timeout`, 128+n `HEADLESS_INTERRUPTED` when this CLI got signal n.
 *
 * A refusal starts nothing, keeps no lock, leaves the state file and the notice's record
 * as they were, and changes nothing on the server (I11). The first stderr line is this
 * command's own: `Error [CODE]: …`, or — once agy was let run — the line naming its
 * process group and how to stop it. Every way out sets `process.exitCode` and returns:
 * the process ends once stdout is written (never cut by `process.exit`).
 *
 * @module cli/commands/ask-headless
 */

import { constants as osConstants } from 'node:os';
import { ExitCode, HeadlessExitCode, ToolPolicyExitCode, WaitExitCode } from '../types';
import { ApiClient, ApiError, isValidWorktreeId } from '../utils/api-client';
import { handleCommandError } from '../utils/command-helpers';
import { INSTANCE_SELECTOR_ERROR, isInstanceSelector } from './instances';
import { pendingAntigravityNotice } from '../utils/antigravity-notice';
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
  AGY_HEADLESS_MAX_TIMEOUT_SECONDS,
  acquireAgyHeadlessLock,
  agyHeadlessLockPath,
  agyHeadlessStatePath,
  headlessIntervalVerdict,
  headlessNow,
  headlessSeatPort,
  isDirectoryHere,
  readAgyHeadlessState,
  resolveOnPath,
  seatFreed,
  type AgyHeadlessSeat,
} from '../../lib/antigravity/headless-lock';
import {
  AGY_COMMAND,
  AGY_HEADLESS_MAX_MESSAGE_LENGTH,
  buildAgyHeadlessEnv,
  lastLines,
  printableOutput,
  startAgyHeadless,
  type AgyHeadlessResult,
} from '../../lib/antigravity/headless-run';

/** stderr code: the seat is taken. */
export const HEADLESS_BUSY = 'HEADLESS_BUSY';
/** stderr code: the last run was less than 60 s ago (or has no end yet). */
export const HEADLESS_COOLDOWN = 'HEADLESS_COOLDOWN';
/** stderr code: agy ran and failed, could not be started, or the seat had to be kept. */
export const HEADLESS_FAILED = 'HEADLESS_FAILED';
/** stderr code: this CLI was signalled (exit 128 + the signal's number). */
export const HEADLESS_INTERRUPTED = 'HEADLESS_INTERRUPTED';

/** The tool `--headless` drives. */
const HEADLESS_TOOL = 'antigravity';

/** How `resolve-target` may have resolved the instance for a headless run (rca §2 #8). */
const ROSTER_RESOLUTIONS: readonly string[] = ['roster', 'primary'];

/** The server's code for an alias two roster rows answer to (as `instances.ts` reads it). */
const AMBIGUOUS_INSTANCE_ALIAS_CODE = 'ambiguous_instance_alias';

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

/** Whether `--headless` was asked for: parsed already, or among the words commander left. */
export function isHeadlessRequested(args: readonly string[], headless: boolean): boolean {
  return headless || args.includes('--headless');
}

/**
 * The line for a commander parse error under `--headless` (exit 2): an unknown option
 * keeps its name, and only when it stood in the message's place (right after the
 * worktree id, more words after it) is it said that a message must not start with `-`;
 * a missing message (a known flag's name in its place is taken as that flag) says to put
 * the message after `--`. Null for any other error (commander's own line and exit).
 * `worktreeId` is the first operand, `words` the command line as typed (commander's
 * `rawArgs`): the flag stood in the message's place when it came right after the id.
 */
export function headlessParseErrorLine(code: string, message: string, worktreeId?: string, words: readonly string[] = []): string | null {
  if (code === 'commander.unknownOption') {
    const flag = /'([^']+)'/.exec(message)?.[1] ?? 'an unknown option';
    const at = worktreeId === undefined ? -1 : words.indexOf(worktreeId);
    const inMessagePlace = at >= 0 && words[at + 1] === flag && words.length > at + 2;
    return inMessagePlace
      ? `Error: --headless: unknown option '${flag}'. If it was meant as the message: a message must not start with "-" (agy would read it as an option). Nothing was started.`
      : `Error: --headless: unknown option '${flag}'. Nothing was started.`;
  }
  if (code === 'commander.missingArgument' || code === 'commander.optionMissingArgument') {
    return `Error: --headless: ${message.replace(/^error:\s*/i, '')} (a message spelled like one of ask's flags is read as that flag; put the options first and the message after \`--\`). Nothing was started.`;
  }
  return null;
}

/** What the run prints as its own lines, before anything held. */
interface Output {
  /** Lines held until this command's first line is out (the usage notice, the client's and the lock's warnings). */
  held: string[];
}

function flushHeld(out: Output): void {
  for (const line of out.held.splice(0)) console.error(line);
}

/** Print `lines` on stderr, then what was held, the JSON on stdout; the exit code is set, not forced. */
function finish(out: Output, code: number, lines: readonly string[], json?: unknown): void {
  for (const line of lines) console.error(line);
  flushHeld(out);
  if (json !== undefined) process.stdout.write(`${JSON.stringify(json, null, 2)}\n`);
  process.exitCode = code;
}

/** An argument error: exit 2. */
function argumentError(out: Output, line: string | readonly string[]): void {
  finish(out, ExitCode.CONFIG_ERROR, typeof line === 'string' ? [line] : line);
}

/** The argument checks of §1-1 / §11-7 / §11-9. Returns false once it has answered. */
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

type Target = { worktreeId: string; instanceId: string | undefined; json?: boolean };

/** The refusal of the headless policy: exit 33. */
function reportHeadlessDenial(out: Output, decision: Exclude<ToolPolicyDecision, { allowed: true }>, target: Target): void {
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

/** A seat or interval refusal: exit 35. `human`: waiting does not clear it, a person has to look. */
function notStarted(
  out: Output,
  code: typeof HEADLESS_BUSY | typeof HEADLESS_COOLDOWN,
  sentence: string,
  target: Target,
  options: { human?: boolean; warnings?: readonly string[] } = {},
): void {
  out.held.unshift(...(options.warnings ?? []));
  const tail = options.human
    ? 'Nothing was started. Waiting does not clear this: do not retry; tell a person.'
    : `Nothing was started. Do not retry in a loop: wait, and keep runs at least ${AGY_HEADLESS_MIN_INTERVAL_MS / 1000} s apart.`;
  finish(
    out,
    HeadlessExitCode.NOT_STARTED,
    [`Error [${code}]: ${sentence} ${tail}`],
    target.json
      ? { worktreeId: target.worktreeId, instanceId: target.instanceId ?? null, cliToolId: HEADLESS_TOOL, headless: true, started: false, code }
      : undefined,
  );
}

const atIso = (ms: number): string => new Date(ms).toISOString();

/** The interval's refusal, or null when agy may start. Read with the lock held. */
function intervalRefusal(now: number): { code: typeof HEADLESS_BUSY | typeof HEADLESS_COOLDOWN; sentence: string; human: boolean } | null {
  const file = agyHeadlessStatePath();
  const verdict = headlessIntervalVerdict(readAgyHeadlessState(), now, AGY_HEADLESS_MIN_INTERVAL_MS);
  switch (verdict.kind) {
    case 'clear':
      return null;
    case 'broken':
      return {
        code: HEADLESS_BUSY,
        human: true,
        sentence: `The state file ${file} cannot be trusted (${verdict.reason}). A person should check that no agy of an earlier headless run is running (ps -ef | grep agy) and remove it: rm ${file}`,
      };
    case 'future': {
      const ahead = Math.ceil(verdict.aheadMs / 1000);
      return verdict.human
        ? {
            code: HEADLESS_COOLDOWN,
            human: true,
            sentence: `The state file ${file} records a run ${ahead} s in the future: the record is broken or the clock stepped back. A person should remove it: rm ${file}`,
          }
        : { code: HEADLESS_COOLDOWN, human: false, sentence: `The state file ${file} records a run ${ahead} s in the future (the clock stepped back?).` };
    }
    case 'open':
      return {
        code: HEADLESS_COOLDOWN,
        human: false,
        sentence: `The headless run started at ${atIso(verdict.startedAt)} has no recorded end; it counts as running until ${atIso(verdict.until)}, then ${AGY_HEADLESS_MIN_INTERVAL_MS / 1000} s more. `
          + `If a person is sure no agy of it is left (ps -ef | grep agy), they may remove ${file}.`,
      };
    case 'cooldown':
      return {
        code: HEADLESS_COOLDOWN,
        human: false,
        sentence: `The last headless agy run on this machine was ${Math.floor(verdict.sinceMs / 1000)} s ago; wait ${Math.ceil(verdict.waitMs / 1000)} s more.`,
      };
  }
}

/** Release a seat that never reached agy; a release that did not free it is said (the exit stays). */
function releaseUnused(out: Output, seat: AgyHeadlessSeat): void {
  const result = seat.release();
  if (!seatFreed(result)) out.held.push(`Warning: the headless seat could not be released (${result}); the next take recovers it.`);
  out.held.push(...seat.warnings.splice(0));
}

/** The signals whose arrival stops agy and its group (§11-6). */
const STOP_SIGNALS: readonly NodeJS.Signals[] = ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT'];

/** Run agy with the seat; every handler added here is removed before it returns. */
async function runWithSeat(
  seat: AgyHeadlessSeat,
  message: string,
  cwd: string,
  timeoutMs: number,
  agyPath: string,
): Promise<{ result: AgyHeadlessResult; interrupted: NodeJS.Signals | null; pid: number | undefined }> {
  let interrupted: NodeJS.Signals | null = null;
  const run = startAgyHeadless(message, { cwd, timeoutMs, agyPath, seat: headlessSeatPort(seat, headlessNow()) });
  const onSignal = (signal: NodeJS.Signals): void => {
    interrupted = interrupted ?? signal;
    run.stop(signal);
  };
  const onExit = (): void => run.stopNow();
  const added: [string, (...args: never[]) => void][] = [];
  if (typeof run.pid === 'number') {
    for (const signal of STOP_SIGNALS) {
      process.on(signal, onSignal);
      added.push([signal, onSignal]);
    }
    process.on('exit', onExit);
    added.push(['exit', onExit]);
    const pgid = run.pid;
    void run.onStarted.then(() => {
      console.error(`agy started: pid ${pgid}, process group ${pgid}. To stop it and everything it started: kill -TERM -${pgid}`);
    });
  }
  try {
    const result = await run.done;
    return { result, interrupted, pid: run.pid };
  } finally {
    for (const [event, handler] of added) process.removeListener(event, handler as (...args: unknown[]) => void);
  }
}

/** The exit code of a signal (128 + its number). */
function signalExitCode(signal: NodeJS.Signals): number {
  const number = (osConstants.signals as Record<string, number | undefined>)[signal];
  return 128 + (typeof number === 'number' ? number : 15);
}

/** The line saying why the seat was kept, or null. */
function seatKeptLine(result: AgyHeadlessResult, pgid: number | undefined): string | null {
  const group = typeof pgid === 'number' ? `${pgid}` : '?';
  if (result.seatKept === 'group') {
    const seen = result.group.state === 'unknown' ? `could not be observed (${result.group.code ?? 'unknown'})` : 'is still there';
    return `Error [${HEADLESS_FAILED}]: agy's process group ${group} ${seen} after SIGTERM and SIGKILL; the seat stays with it and the next run is refused until it is gone. `
      + `A person can look with: ps -o pid,pgid,command -g ${group}`;
  }
  if (result.seatKept === 'end-record') {
    return `Error [${HEADLESS_FAILED}]: the end of the run could not be recorded (${result.recordError ?? 'unknown error'}); the seat is kept. `
      + 'The next run recovers it, and counts this run as running until its limit.';
  }
  if (result.seatKept === 'release') {
    return `Error [${HEADLESS_FAILED}]: the seat could not be released (${result.release ?? 'not released'}); it is kept with agy's process group ${group}.`;
  }
  return null;
}

/** The line for a run that ended badly by itself (36), or null. */
function failureLine(result: AgyHeadlessResult): string | null {
  switch (result.end) {
    case 'spawn-failed':
      return `Error [${HEADLESS_FAILED}]: agy could not be started (${result.error ?? 'unknown error'}). Nothing ran.`;
    case 'not-started':
      if (result.notStarted === 'hand-off') return `Error [${HEADLESS_FAILED}]: the seat could not be handed to agy's process group; agy was not started.`;
      if (result.notStarted === 'record-start') {
        return `Error [${HEADLESS_FAILED}]: the start of the run could not be recorded (${result.recordError ?? 'unknown error'}); agy was not started.`;
      }
      return `Error [${HEADLESS_FAILED}]: the sentry was gone before agy was let run; agy was not started.`;
    case 'output-limit':
      return `Error [${HEADLESS_FAILED}]: agy wrote more output than can be held (stdout and stderr together); it was stopped with its process group.`;
    case 'signaled':
      return `Error [${HEADLESS_FAILED}]: agy was stopped by ${result.signal ?? 'a signal'}.`;
    case 'stopped':
      return `Error [${HEADLESS_FAILED}]: agy was stopped.`;
    case 'timed-out':
      return null;
    case 'exited':
      return result.exitCode === 0 ? null : `Error [${HEADLESS_FAILED}]: agy exited with code ${result.exitCode ?? 'unknown'}. Its answer, if any, is on stdout.`;
  }
}

/** Print agy's answer and set the run's exit code. */
function reportRun(
  out: Output,
  run: { result: AgyHeadlessResult; interrupted: NodeJS.Signals | null; pid: number | undefined },
  target: Target,
  timeoutSeconds: number,
  warnings: string[],
): void {
  const { result } = run;
  const printed = printableOutput(result.stdout);
  const lines: string[] = [];
  const kept = seatKeptLine(result, run.pid);
  const failed = failureLine(result);
  let code: number = ExitCode.SUCCESS;
  let jsonCode: string | null = null;
  if (run.interrupted) {
    code = signalExitCode(run.interrupted);
    jsonCode = HEADLESS_INTERRUPTED;
    lines.push(`Error [${HEADLESS_INTERRUPTED}]: this CLI got ${run.interrupted}; agy's process group was stopped. Exit ${code} (128 + the signal's number).`);
    if (kept) lines.push(kept);
  } else if (kept) {
    code = HeadlessExitCode.FAILED;
    jsonCode = HEADLESS_FAILED;
    lines.push(kept);
    if (failed) lines.push(failed);
    if (result.end === 'timed-out') lines.push(`Timeout: agy did not finish within ${timeoutSeconds}s.`);
  } else if (result.end === 'timed-out') {
    code = WaitExitCode.TIMEOUT;
    jsonCode = 'TIMEOUT';
    lines.push(`Timeout: agy did not finish within ${timeoutSeconds}s; it was stopped with its process group. Its answer may be partial.`);
  } else if (failed) {
    code = HeadlessExitCode.FAILED;
    jsonCode = HEADLESS_FAILED;
    lines.push(failed);
  }
  const tail = lastLines(result.stderr);
  if (tail.length > 0) lines.push(...tail);
  if (printed.truncated) lines.push('Note: agy\'s answer was cut at 100 KB.');
  out.held.push(...warnings.splice(0));
  for (const line of lines) console.error(line);
  flushHeld(out);

  if (target.json) {
    const base = { worktreeId: target.worktreeId, instanceId: target.instanceId ?? null, cliToolId: HEADLESS_TOOL, headless: true };
    const body = result.started
      ? { ...base, output: printed.output, exitCode: result.exitCode, ...(jsonCode ? { code: jsonCode } : {}) }
      : { ...base, started: false, code: jsonCode ?? HEADLESS_FAILED };
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
  } else if (printed.output !== '') {
    process.stdout.write(printed.output.endsWith('\n') ? printed.output : `${printed.output}\n`);
  }
  process.exitCode = code;
}

/** `GET /api/worktrees/:id/resolve-target` (reads the worktree row and the roster; observes no session). */
interface ResolveTargetAnswer {
  cliToolId?: string;
  instanceId?: string;
  resolvedBy?: string;
}

/**
 * The instance, read without observing any session: an antigravity instance on the
 * roster (or the primary `antigravity`). Null once it has answered (exit 2).
 */
async function resolveHeadlessInstance(reader: ApiClient, out: Output, worktreeId: string, selector: string): Promise<string | null> {
  let answer: ResolveTargetAnswer;
  try {
    answer = await reader.get<ResolveTargetAnswer>(
      `/api/worktrees/${encodeURIComponent(worktreeId)}/resolve-target?instance=${encodeURIComponent(selector)}`,
    );
  } catch (error) {
    if (error instanceof ApiError && error.apiCode === AMBIGUOUS_INSTANCE_ALIAS_CODE) {
      argumentError(out, [
        `Error: ${error.payload?.error ?? `--instance '${selector}' is ambiguous.`}`,
        ...(error.payload?.issues ?? []).map((candidate) => `  - ${candidate}`),
      ]);
      return null;
    }
    throw error;
  }
  const instanceId = answer?.instanceId ?? selector;
  if (answer?.cliToolId !== HEADLESS_TOOL) {
    argumentError(out, `Error: --headless drives antigravity only; instance '${instanceId}' is ${answer?.cliToolId ?? 'unknown'}. Nothing was started.`);
    return null;
  }
  if (!ROSTER_RESOLUTIONS.includes(answer.resolvedBy ?? '')) {
    argumentError(
      out,
      `Error: --headless: instance '${selector}' is not on the roster of worktree '${worktreeId}' (the server resolved it by ${answer.resolvedBy ?? 'unknown'}). `
        + `Name an antigravity instance from \`commandmate instances ${worktreeId}\`, or 'antigravity'. Nothing was started.`,
    );
    return null;
  }
  return instanceId;
}

/** The worktree's path from the list without status (`?includeStatus=0`: no session is probed). */
async function worktreePathOf(reader: ApiClient, worktreeId: string): Promise<string> {
  const list = await reader.get<{ worktrees?: Array<{ id?: unknown; path?: unknown }> }>('/api/worktrees?includeStatus=0');
  const row = (Array.isArray(list?.worktrees) ? list.worktrees : []).find((entry) => entry?.id === worktreeId);
  return typeof row?.path === 'string' ? row.path : '';
}

/**
 * The `--headless` branch of `ask`. Sets `process.exitCode` and returns (a refusal before
 * the parse of `--timeout` may still exit through ask's own helpers).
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
    if (timeoutSeconds > AGY_HEADLESS_MAX_TIMEOUT_SECONDS) {
      argumentError(out, `Error: --headless: --timeout is at most ${AGY_HEADLESS_MAX_TIMEOUT_SECONDS} seconds. Nothing was started.`);
      return;
    }
    const deadlineAt = context.startedAt + timeoutSeconds * 1000;
    const client = new ApiClient({ token: options.token, onWarning: (line) => out.held.push(line) });

    // 2. The target: two reads that observe no session, bounded by --timeout.
    const reader = client.withDeadline(deadlineAt);
    const instanceId = await resolveHeadlessInstance(reader, out, worktreeId, options.instance as string);
    if (instanceId === null) return;
    const target: Target = { worktreeId, instanceId, json: options.json };
    const notice = pendingAntigravityNotice(HEADLESS_TOOL);
    if (notice) out.held.push(...notice.lines);
    const cwd = await worktreePathOf(reader, worktreeId);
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
          ? `The seat of headless agy runs on this machine (${agyHeadlessLockPath()}) could not be read.`
          : `Another headless agy run holds the seat on this machine${lock.heldBy ? ` (${lock.heldBy})` : ''}; it frees once that run's process group is gone. `
            + `If it does not clear and no agy is running, a person should look at ${agyHeadlessLockPath()}.`,
        target,
        { warnings: lock.warnings },
      );
      return;
    }

    // 5. The interval, read with the seat held.
    let refusal: ReturnType<typeof intervalRefusal>;
    try {
      refusal = intervalRefusal(headlessNow());
    } catch (error) {
      releaseUnused(out, lock);
      throw error;
    }
    if (refusal) {
      releaseUnused(out, lock);
      notStarted(out, refusal.code, refusal.sentence, target, { human: refusal.human });
      return;
    }

    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      releaseUnused(out, lock);
      finish(out, WaitExitCode.TIMEOUT, [`Timeout: ${timeoutSeconds}s ran out before agy was started. Nothing was started.`], options.json
        ? { worktreeId, instanceId, cliToolId: HEADLESS_TOOL, headless: true, started: false, code: 'TIMEOUT' }
        : undefined);
      return;
    }

    // agy on the child's PATH, as the sentry's exec would find it; none: nothing is started or recorded.
    const agyPath = resolveOnPath(AGY_COMMAND, buildAgyHeadlessEnv().PATH);
    if (agyPath === null) {
      releaseUnused(out, lock);
      finish(out, HeadlessExitCode.FAILED, [`Error [${HEADLESS_FAILED}]: agy could not be started (not found on PATH); is agy on PATH? Nothing ran.`], options.json
        ? { worktreeId, instanceId, cliToolId: HEADLESS_TOOL, headless: true, started: false, code: HEADLESS_FAILED }
        : undefined);
      return;
    }

    // 6. The run. The notice counts as shown from here.
    notice?.record();
    const run = await runWithSeat(lock, message, cwd, remaining, agyPath);
    reportRun(out, run, target, timeoutSeconds, lock.warnings);
  } catch (error) {
    flushHeld(out);
    handleCommandError(error);
  }
}
