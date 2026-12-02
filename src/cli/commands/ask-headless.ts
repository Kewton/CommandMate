/**
 * `commandmate ask <worktree-id> "<request>" --instance <antigravity> --headless`
 * (Issue #4698, design-4698-v4 §1・§11・§12; rca-4698-ab §1・§2).
 *
 * The one way an AI may hand agy a request: this CLI process starts `agy -p <request>`
 * itself, once, in the worktree, and prints the answer. No HTTP route starts it and
 * nothing is typed into a tmux session. The server is read once, and only after the tool
 * policy allowed the run: `GET /api/worktrees/:id/resolve-target?instance=…&with=path`
 * (the roster, the worktree row; it observes no session and writes nothing — I11, the
 * static guard `headless-read-no-write-4698`). That one request is all that reaches the
 * server: the read is `ApiClient.getOnce`, one node:http request (`agent: false`; t7: fetch
 * resends a GET answered 421), every status as it is — a 30x is exit 2, its Location is not
 * requested — and it is bounded by the command's one monotonic deadline (S8), not the client's
 * wall-clock `withDeadline`; D5's turn at the release counts on the same deadline. In order, stopping at the first
 * refusal:
 *
 *   1. the arguments (exit 2): a flag `--headless` does not combine with (`--agent`,
 *      `--async`, `--reply-to`, `--allow-relay-chain`), an empty message, one that
 *      starts with `-`, one over 10000 characters (never cut), `--timeout` over 3600;
 *   2. the tool policy's headless column (exit 33 `TOOL_POLICY_DENIED`): only from a
 *      terminal, a CommandMate session or an AI agent. The usage declaration is not read,
 *      and nothing is sent to the server (the JSON's `instanceId` is null: not resolved);
 *   3. the target (exit 2), the one read: an antigravity instance ON THE ROSTER (or the
 *      primary `antigravity`) — an id the server only resolved by the worktree's default is
 *      refused (rca §2 #8) — whose worktree's path is a directory here. A server that does
 *      not answer the path is older than this CLI (exit 2; nothing else is read);
 *   4. the seat (exit 35 `HEADLESS_BUSY`): the machine lock `agy-headless`, taken without
 *      waiting. It is held by agy's process group (its sentry's) until that group is gone;
 *   5. the interval (exit 35 `HEADLESS_COOLDOWN`): from the state file only — 60 s after
 *      the last run's end; a start without an end counts as running until its limit;
 *   6. the run (`headless-run.ts`): exit 0 with agy's answer, 36 `HEADLESS_FAILED` (agy
 *      exited non-zero, could not be started, wrote too much, was killed, or the seat had
 *      to be kept: its group was not seen gone, the end not recorded, the release refused),
 *      124 on `--timeout` (also when it runs out before agy started, with `--json`'s JSON),
 *      128+n `HEADLESS_INTERRUPTED` when this CLI got signal n.
 *
 * A refusal starts nothing, keeps no lock, leaves the state file and the notice's record
 * as they were, and changes nothing on the server (I11). The first stderr line is this
 * command's own: `Error [CODE]: …`, or — once the line to the sentry was written — the
 * line naming agy's process group and how to stop it. Every way out sets
 * `process.exitCode` and returns: the process ends once stdout is written (never cut by
 * `process.exit`), and nothing of the run keeps it alive.
 *
 * @module cli/commands/ask-headless
 */

import { constants as osConstants } from 'node:os';
import { ExitCode, HeadlessExitCode, ToolPolicyExitCode, WaitExitCode } from '../types';
import { ApiClient, ApiError, DeadlineExceededError, isDeadlineExceeded, isValidWorktreeId } from '../utils/api-client';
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
  agyHeadlessGenPath,
  agyHeadlessLockPath,
  agyHeadlessStatePath,
  headlessIntervalVerdict,
  headlessNow,
  headlessSeatPort,
  isDirectoryHere,
  monotonicDeadline,
  monotonicNow,
  readAgyHeadlessState,
  resolveOnPath,
  seatFreed,
  type AgyHeadlessHolder,
  type AgyHeadlessSeat,
  type MonotonicDeadline,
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

type Target = { worktreeId: string; instanceId: string | null; json?: boolean };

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

/**
 * The seat held by another run (35). The holder is recorded by number only: a number the
 * probe answers alive may be another process that got the same pid / process group after
 * the run ended (opus r2 P2-1, codex r2 P3-1), so a person is told where the holder is
 * recorded and how to look, and that the number alone does not prove it.
 */
function busySentence(heldBy: string | null, holder: AgyHeadlessHolder | null): string {
  const lock = agyHeadlessLockPath();
  // opus r3 P3: `g*/owner*` names the first owner (`owner`) and the hand-offs (`owner.h<k>`); a
  // holder recorded without a group is said so — its pid does not lead a group of its own.
  let where = '; look with pgrep -l -g <its pgid>';
  if (holder?.pgid != null) where = `; its process group was ${holder.pgid}: pgrep -l -g ${holder.pgid}`;
  else if (holder?.pid != null) where = `; its process group is not recorded (pid ${holder.pid}: ps -o pid,pgid,command -p ${holder.pid})`;
  return `Another headless agy run holds the seat on this machine${heldBy ? ` (${heldBy})` : ''}; it frees once that run's process group is gone. `
    + `The holder is recorded in ${lock}/owner and ${agyHeadlessGenPath()}/g*/owner*${where}. `
    + 'A process on that number may be another one that got the same number after the run ended: the same number alone does not show it is that run. '
    + `If it does not clear, tell a person to look (an earlier run killed with SIGKILL leaves its record there).`;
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
  deadline: MonotonicDeadline,
  agyPath: string,
): Promise<{ result: AgyHeadlessResult; interrupted: NodeJS.Signals | null; pid: number | undefined }> {
  let interrupted: NodeJS.Signals | null = null;
  const timeoutMs = Math.max(1, Math.ceil(deadline.remainingMs()));
  const run = startAgyHeadless(message, { cwd, timeoutMs, agyPath, seat: headlessSeatPort(seat, headlessNow(), deadline), deadline });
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
    // codex r2 P2-2: said only once the line to the sentry was written (onStarted)
    void run.onStarted.then(() => {
      console.error(
        `agy started: process group ${pgid} (its sentry, pid ${pgid}, holds the seat). To stop it and everything it started: kill -TERM -${pgid}; if anything is left: kill -KILL -${pgid}`,
      );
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

/**
 * What was done to agy's process group, as a clause (codex r3 P2-4, r4 P3-2): each signal as it
 * went — sent, its send failed (nothing more was sent), or nothing sent (only observed).
 */
export function stopClause(result: Pick<AgyHeadlessResult, 'stop' | 'stopError' | 'signals'>): string {
  const code = result.stopError ?? 'unknown';
  const signals = result.signals;
  if (result.stop === 'observed') return 'nothing was sent to it (its sentry was gone first; it was only observed)';
  if (result.stop === 'failed') {
    if (signals?.term === 'sent' && signals.kill === 'failed') return `SIGTERM was sent; SIGKILL could not be sent (${code}); nothing more was sent, it was only observed`;
    if (signals?.term === 'failed') return `SIGTERM could not be sent (${code}); nothing more was sent, it was only observed`;
    return `the signals to it could not be sent (${code}); nothing more was sent, it was only observed`;
  }
  if (signals?.term === 'sent' && signals.kill === 'none') return 'after SIGTERM';
  return 'after SIGTERM and SIGKILL';
}

/** The line saying why the seat was kept, or null. */
function seatKeptLine(result: AgyHeadlessResult, pgid: number | undefined): string | null {
  const group = typeof pgid === 'number' ? `${pgid}` : '?';
  if (result.seatKept === 'group') {
    const seen = result.group.state === 'unknown' ? `could not be observed (${result.group.code ?? 'unknown'})` : 'is still there';
    return `Error [${HEADLESS_FAILED}]: agy's process group ${group} ${seen}; ${stopClause(result)}. The seat stays with it and the next run is refused until it is gone. `
      + `A person can look with: pgrep -l -g ${group}`;
  }
  if (result.seatKept === 'end-record') {
    return `Error [${HEADLESS_FAILED}]: the end of the run could not be recorded (${result.recordError ?? 'unknown error'}); the seat is kept. `
      + 'The next run recovers it, and counts this run as running until its limit.';
  }
  if (result.seatKept === 'release' && result.release === 'deferred' && result.notStarted === 'hand-off' && result.handOffStage === 'tmp') {
    // opus r2 P3, codex r4 P2-4: only a hand-off stopped before the <lock> was rewritten (stage tmp: T0
    // was checked) leaves the <lock> naming this CLI; a publish that went out (mv, verify) is not known to
    return `Error [${HEADLESS_FAILED}]: the seat could not be released (deferred); the seat stays with this CLI's own record and is free once this CLI has exited (the next run recovers it).`;
  }
  if (result.seatKept === 'release' && result.release === 'deferred') {
    // pm §3 (codex r3 P2-3): any other deferred (a number reused, an observation unknown, the
    // generation's end not written) is not known to free when this CLI exits: kept, a person looks
    return `Error [${HEADLESS_FAILED}]: the seat could not be released (deferred); it is kept, and whether it frees once this CLI has exited cannot be told from here. `
      + `If the next run is refused, tell a person to look (${agyHeadlessLockPath()}/owner, ${agyHeadlessGenPath()}/g*/owner*).`;
  }
  if (result.seatKept === 'release' && result.release === 'kept') {
    // pm §3 (plan A), codex r4 P2-4: D5's `kept` is always kept; whose record the <lock> names is not asserted
    return `Error [${HEADLESS_FAILED}]: the seat could not be released (kept): that this run's holding ended cannot be told from here; it is kept. `
      + `If the next run is refused, tell a person to look (${agyHeadlessLockPath()}/owner, ${agyHeadlessGenPath()}/g*/owner*).`;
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
      if (result.notStarted === 'deadline') return null;
      if (result.notStarted === 'hand-off') return `Error [${HEADLESS_FAILED}]: the seat could not be handed to agy's process group; agy was not started.`;
      if (result.notStarted === 'record-start') {
        return `Error [${HEADLESS_FAILED}]: the start of the run could not be recorded (${result.recordError ?? 'unknown error'}); agy was not started.`;
      }
      return `Error [${HEADLESS_FAILED}]: the sentry was gone before agy was let run; agy was not started.`;
    case 'output-limit':
      // codex r4 P3-2: "stopped" only once the group was seen gone
      return result.group.state === 'gone'
        ? `Error [${HEADLESS_FAILED}]: agy wrote more output than can be held (stdout and stderr together); it was stopped with its process group.`
        : `Error [${HEADLESS_FAILED}]: agy wrote more output than can be held (stdout and stderr together); its process group: ${stopClause(result)}.`;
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
  const ranOut = result.end === 'not-started' && result.notStarted === 'deadline';
  if (run.interrupted) {
    code = signalExitCode(run.interrupted);
    jsonCode = HEADLESS_INTERRUPTED;
    // codex r2 P2-1 / r3 P2-4: what is said of the group is what was done to it and seen of it
    const seen = result.group.state === 'gone' ? 'seen gone' : 'not seen gone';
    lines.push(`Error [${HEADLESS_INTERRUPTED}]: this CLI got ${run.interrupted}; agy's process group was ${seen}, ${stopClause(result)}. Exit ${code} (128 + the signal's number).`);
    if (kept) lines.push(kept);
  } else if (kept) {
    code = HeadlessExitCode.FAILED;
    jsonCode = HEADLESS_FAILED;
    lines.push(kept);
    if (failed) lines.push(failed);
    if (result.end === 'timed-out') lines.push(`Timeout: agy did not finish within ${timeoutSeconds}s.`);
    if (ranOut) lines.push(`Timeout: ${timeoutSeconds}s ran out before agy was started. Nothing was started.`);
  } else if (ranOut) {
    // S8 (codex r3 P2-2): the deadline ran out right before the line to the sentry
    code = WaitExitCode.TIMEOUT;
    jsonCode = 'TIMEOUT';
    lines.push(`Timeout: ${timeoutSeconds}s ran out before agy was started. Nothing was started.`);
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

/** `GET /api/worktrees/:id/resolve-target?…&with=path` (the roster and the worktree row; observes no session, writes nothing). */
interface ResolveTargetAnswer {
  cliToolId?: string;
  instanceId?: string;
  resolvedBy?: string;
  worktreeId?: string;
  worktreePath?: string;
}

/** The line for a redirect from resolve-target (not followed: I11 on the wire, codex r3 P1-1). */
export function headlessRedirectError(status: number): string {
  return `Error: --headless: the server answered resolve-target with a redirect (${status}); it is not followed (nothing else is requested). Check CM_PORT / the server's address. Nothing was started.`;
}

/** The line for a server that does not answer the path (older than this CLI). */
export const HEADLESS_OLD_SERVER_ERROR =
  'Error: --headless: the server did not answer the worktree\'s path (resolve-target with=path); it is older than this CLI. Update and restart the server. Nothing was started.';

/**
 * The target, in the one read (I11-b): an antigravity instance on the roster (or the
 * primary `antigravity`) and the worktree's path. Null once it has answered (exit 2).
 *
 * One request on the wire (t7, I11 the fourth time): `getOnce` — node:http, nothing followed or
 * resent; a 30x is exit 2 and its Location is never requested. Bounded by `deadline` (S8): what
 * is left of it, timed by the event loop's monotonic clock; past it: {@link DeadlineExceededError} (124).
 */
async function resolveHeadlessTarget(
  reader: ApiClient,
  out: Output,
  worktreeId: string,
  selector: string,
  deadline: MonotonicDeadline,
): Promise<{ instanceId: string; cwd: string } | null> {
  let answer: ResolveTargetAnswer;
  const left = deadline.remainingMs();
  if (left <= 0) throw new DeadlineExceededError();
  try {
    answer = await reader.getOnce<ResolveTargetAnswer>(
      `/api/worktrees/${encodeURIComponent(worktreeId)}/resolve-target?instance=${encodeURIComponent(selector)}&with=path`,
      left,
    );
  } catch (error) {
    if (isDeadlineExceeded(error)) throw new DeadlineExceededError();
    if (error instanceof ApiError && typeof error.statusCode === 'number' && error.statusCode >= 300 && error.statusCode < 400) {
      argumentError(out, headlessRedirectError(error.statusCode));
      return null;
    }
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
  if (typeof answer.worktreeId !== 'string' || typeof answer.worktreePath !== 'string') {
    argumentError(out, HEADLESS_OLD_SERVER_ERROR);
    return null;
  }
  return { instanceId, cwd: answer.worktreePath };
}

/**
 * The `--headless` branch of `ask`. Sets `process.exitCode` and returns (a refusal before
 * the parse of `--timeout` may still exit through ask's own helpers).
 */
export async function runHeadlessAsk(
  worktreeId: string,
  message: string,
  options: HeadlessAskOptions,
  /**
   * `startedAtMonotonic`: when the command started, on {@link monotonicNow} (S8: every budget of
   * the run counts from it). `startedAt` (the wall clock) is not read for any budget.
   */
  context: { startedAt?: number; startedAtMonotonic?: number; parseTimeout: (raw: string | undefined) => number },
): Promise<void> {
  const out: Output = { held: [] };
  const startedAtMonotonic = context.startedAtMonotonic ?? monotonicNow();
  let target: Target = { worktreeId, instanceId: null, json: options.json };
  let timeoutSeconds = 0;
  try {
    if (!checkArguments(out, worktreeId, message, options)) return;
    timeoutSeconds = context.parseTimeout(options.timeout);
    if (timeoutSeconds > AGY_HEADLESS_MAX_TIMEOUT_SECONDS) {
      argumentError(out, `Error: --headless: --timeout is at most ${AGY_HEADLESS_MAX_TIMEOUT_SECONDS} seconds. Nothing was started.`);
      return;
    }

    // 2. The headless column of the tool policy, before anything is sent; the declaration is not read.
    const origin = resolveSendOrigin().origin;
    const decision = decideHeadlessToolPolicy({ tool: HEADLESS_TOOL, operation: 'ask', origin });
    if (!decision.allowed) {
      reportHeadlessDenial(out, decision, target);
      return;
    }

    // 3. The target: the one read, bounded by --timeout on the one monotonic deadline (S8).
    const deadline = monotonicDeadline(timeoutSeconds * 1000, startedAtMonotonic);
    const client = new ApiClient({ token: options.token, onWarning: (line) => out.held.push(line) });
    const located = await resolveHeadlessTarget(client, out, worktreeId, options.instance as string, deadline);
    if (located === null) return;
    const { instanceId, cwd } = located;
    target = { worktreeId, instanceId, json: options.json };
    const notice = pendingAntigravityNotice(HEADLESS_TOOL);
    if (notice) out.held.push(...notice.lines);
    if (!isDirectoryHere(cwd)) {
      argumentError(out, `Error: --headless: the worktree's path (${cwd || 'none'}) is not a directory on this machine. Nothing was started.`);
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
          : busySentence(lock.heldBy, lock.holder),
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

    // S8: the time left is measured on the one monotonic deadline (and again right before the line)
    if (deadline.remainingMs() <= 0) {
      releaseUnused(out, lock);
      finish(out, WaitExitCode.TIMEOUT, [`Timeout: ${timeoutSeconds}s ran out before agy was started. Nothing was started.`], options.json
        ? { worktreeId, instanceId, cliToolId: HEADLESS_TOOL, headless: true, started: false, code: 'TIMEOUT' }
        : undefined);
      return;
    }

    // agy on the child's PATH, as the spawn finds it (a relative entry from the worktree); none: nothing is started or recorded.
    const agyPath = resolveOnPath(AGY_COMMAND, buildAgyHeadlessEnv().PATH, cwd);
    if (agyPath === null) {
      releaseUnused(out, lock);
      finish(out, HeadlessExitCode.FAILED, [`Error [${HEADLESS_FAILED}]: agy could not be started (not found on PATH); is agy on PATH? Nothing ran.`], options.json
        ? { worktreeId, instanceId, cliToolId: HEADLESS_TOOL, headless: true, started: false, code: HEADLESS_FAILED }
        : undefined);
      return;
    }

    // 6. The run. The notice counts as shown from here.
    notice?.record();
    const run = await runWithSeat(lock, message, cwd, deadline, agyPath);
    reportRun(out, run, target, timeoutSeconds, lock.warnings);
  } catch (error) {
    if (isDeadlineExceeded(error)) {
      // codex r2 P2-5: the server did not answer before --timeout: 124, with the JSON
      finish(out, WaitExitCode.TIMEOUT, [`Timeout: ${timeoutSeconds}s ran out before agy was started (the server did not answer in time). Nothing was started.`], options.json
        ? { worktreeId, instanceId: target.instanceId, cliToolId: HEADLESS_TOOL, headless: true, started: false, code: 'TIMEOUT' }
        : undefined);
      return;
    }
    flushHeld(out);
    handleCommandError(error);
  }
}
