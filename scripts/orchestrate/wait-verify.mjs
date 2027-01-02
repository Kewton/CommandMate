#!/usr/bin/env node
/**
 * `/orchestrate` 3-3: wait for a worker, verify it, confirm the verdict belongs
 * to the finished work, turn Auto-Yes off, and record the verdict in the run
 * record (Issue #3477).
 *
 * The 2026-10-06〜07 runs rebuilt this loop in the session scratchpad. What was
 * easy to lose with it:
 *   - `--instance` and `--on-prompt human` on every wait (3-3);
 *   - the completion checks of 3-3: a worker can close a turn mid-work (an
 *     Antigravity `schedule`, #2605; a Command Code `hook_stop` of the turn
 *     before winning over the one being generated, #2429), `wait` reads that
 *     turn end as completion, and the verification then judges an unfinished
 *     tree. A verdict is taken only after the completion signal
 *     (`IMPL_COMPLETED`, Command Code and Antigravity, #4238; OpenCode V2, #4878) is on
 *     screen, no commit landed after the verification started, and the tree is
 *     clean; a verification that saw an earlier state is redone with
 *     `verify --task`;
 *   - Auto-Yes left on after the verdict: a worker that parks `/create-pr` in
 *     its composer gets it confirmed by the next Auto-Yes Enter. It is turned
 *     off only once the verdict is confirmed (the worker may still be working
 *     before that), retried, and read back;
 *   - the verdict itself, which lived only in the wait log. It goes to the
 *     `verify` stage of `run-log.mjs`, with the HEAD the verification saw and,
 *     when the gates recorded it, the waits apart from the execution
 *     (`queueSec` / `mutexSec` / `runSec`, verifyTiming, #3909);
 *   - a second contract sent to the same worktree and instance while this
 *     waits (#3587): the worker's turn end then belongs to the new task, and
 *     verifying the old one (narrower scope) only fails and holds the gates.
 *     The wait runs without `--verify` and this script starts `verify --task`
 *     itself (every call since #3883 N8), so the moment before a verification
 *     is its own. The task list is read while waiting,
 *     right before every verification and again before the verdict is taken;
 *     a newer task ends the call without a verdict. A `--task` older than the
 *     newest TASK_LIST_LIMIT is read on its own (`task show`), and a list that
 *     fails at the start is read again before the wait begins, so the call
 *     stays tied to the task it started on (#3633);
 *   - which execution a file or a signal belongs to (#3883). The log was
 *     `wait-<issue>.log` for every PR and every attempt of an Issue, and the
 *     watched wait's `.exit` next to it, so two calls could share a log and
 *     read each other's exit status. Each call now takes a log of its own
 *     (execution-key.mjs: `wait-<issue>[-<item>][.a<n>].log`, created
 *     exclusively; an existing `--log` is refused), the `.exit` carries a
 *     token only this call knows, and the record carries the work item and
 *     the execution key. The verification is judged by the run id it printed
 *     (`Verifying: <wt> (run <id>)`, read back with `verify show`), not by the
 *     newest run of the worktree. The completion signal is taken from this
 *     task's reply (`reply --since <task start>`; after a re-instruction, from
 *     its send on: `--signal-since`, else this call's start, #4238; a
 *     `--reverify` keeps the boundary of the call before it), or from
 *     the pane only after a turn of this task ended, and is tied to the HEAD
 *     it was seen at; for
 *     an instance that needs it, no verification starts before it. A run of
 *     the worktree that is still going (`already in progress`, a
 *     re-instruction's old run) is waited out and the verification started
 *     again, and an Auto-Yes that cannot be read back after `--disable` is
 *     `unknown`, not `off`;
 *   - which environment a verdict was taken in (#3883 H-8). env-clean does not
 *     see the content of files that were already there (the global model of
 *     `~/.claude/settings.json`, the worktree's settings, the lockfile, the
 *     `node_modules` tree and its versions). The call keeps a manifest of them
 *     (env-manifest.mjs) at its start, before each verification it starts and
 *     after the verdict, in `<log>.env.json`. A change during the last
 *     verification means no verdict (exit 3); a change during the work is
 *     recorded with the verdict (`env-changed=`), which holds for the
 *     environment it names (`env=<hash>`). Every call waits with a plain
 *     `wait` and starts `verify` itself (#3883 N8): `wait --verify` started
 *     the verification inside the CLI right after the turn end, so no manifest
 *     could be taken between the two; a manifest read off its log was taken
 *     after the verification had begun.
 *
 * A passed verdict is never reused: it belongs to a task, a contract and an
 * env-clean baseline taken when that task started, none of which a HEAD names.
 * Every call waits and verifies.
 *
 * Exit code: the verdict (0 pass / 20 fail / 21 no work) or the wait's own
 * (10 prompt / 124 timeout …), so 3-4's table still applies. 3 means the
 * verdict could not be tied to the finished work (no completion signal, a
 * commit after the verification started without a task to re-verify, or
 * uncommitted changes behind a pass, or a newer task for the same instance), or
 * that no verification was started: the waits for the machine's other heavy
 * runs used up the call's budget (VERIFY_BUDGET_MS, resource-budget.mjs), or
 * `ps` could not be read (`unconfirmed: heavy-wait outer …`, #4934 S1b).
 * A 99 whose run SKIPped gates only for `reason=mutex-wait` is not returned
 * at once: the verification is started again up to `--mutex-retries` times
 * (default DEFAULT_MUTEX_RETRIES, #3938), and 99 is returned once that limit
 * is reached. 2 is a usage error or an `--instance` the server cannot resolve (nothing is
 * sent then), or a verification that was not started because the task's stored
 * contract cannot be read, differs from its contract file, or selects `unit`
 * without the reason line (no record, Auto-Yes kept; #4875, #4891); 1 means the
 * verdict could not be recorded.
 *
 * Usage:
 *   node scripts/orchestrate/wait-verify.mjs --run-dir <dir> --issues <range> --issue <N>
 *        --wt <worktree-id> --worktree <path> --instance <agent>
 *        [--task <id>] [--model <opus|sonnet|->] [--timeout <sec>] [--log <file>]
 *        [--after-reinstruct] [--require-signal] [--signal-timeout <sec>] [--cli <commandmatedev>] [--item <work item>]
 *        [--mutex-retries <n>] [--signal-since <iso8601>] [--reverify]
 *   node scripts/orchestrate/wait-verify.mjs --auto-yes-off --wt <worktree-id> --instance <agent> [--cli <commandmatedev>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { appendRecord, envCleanItemsNote, envCleanShared, formatEnvCleanShared, inItem, readRecords } from './run-log.mjs';
import { dirtyPaths } from './dirty-tree.mjs';
import { resolveInstanceThroughCli } from './resolve-instance.mjs';
import { allocateLog, claimLog, executionKey, itemProblem, workItemName } from './execution-key.mjs';
import { diffManifest, manifestHash, takeManifest } from './env-manifest.mjs';
import { askWait, budgetOf, budgetProblem, entryWaits, holdHint, waitHold, waitWithoutBudget, waitedFields } from './resource-budget.mjs';

export const DEFAULT_TIMEOUT_SEC = 10800;
export const DEFAULT_SIGNAL_TIMEOUT_SEC = 1800;
export const SIGNAL_POLL_SEC = 30;
export const AUTO_YES_ATTEMPTS = 3;
/** How often a watched wait looks for its exit status; the task list is read every SIGNAL_POLL_SEC. */
export const EXIT_POLL_MS = 500;
/** Tasks read to find a newer one (newest first). */
export const TASK_LIST_LIMIT = 20;
/** Upper bound for a side query (task list, instance roster): past it the check is skipped. */
export const QUERY_TIMEOUT_MS = 15_000;
/**
 * Reads of the task list before the wait starts (#3633 B): `wait --verify`
 * binds its task before polling (src/cli/commands/wait.ts), and the split path
 * does the same here, so a list that fails once does not leave the
 * verification without the task the wait began on.
 */
export const START_TASK_ATTEMPTS = 3;
export const START_TASK_RETRY_MS = 5_000;
/**
 * A verification of the worktree that is still running when this call starts
 * its own (`already in progress`, 409): waited for, polled every SIGNAL_POLL_SEC,
 * and the verification started again at most VERIFY_BUSY_ATTEMPTS times (#3883).
 */
/**
 * The busy wait (#4463, replacing #4459's limits): a run that `verify show` still reads as
 * `running` is alive, and is waited for — queued for a slot, waiting on a mutex or inside a long
 * gate, its rows do not move for hours, so their moving is no sign of life (Sprint 7, #4459
 * reviews 1–3). A run whose execution died while the server lives on closes its own row (the
 * runner's kill, its catch, and since #4463 its release of held pipes and its git limits), and a
 * server that died answers nothing. So the wait gives up (exit 99, never a verdict) only when:
 * - the server has not answered for VERIFY_UNREACHABLE_SEC (a rebuild takes minutes; a restarted
 *   server closes the run as `error`, and the wait then verifies again), or
 * - VERIFY_BUSY_CAP_SEC ran out. One named constant, not a formula over verify.yaml: a formula
 *   kept undercounting the real worst (gates a contract adds, a mutex wait per retry) and could be
 *   made infinite by a value the server refuses (#4463 review 2). It is what ends a row left
 *   `running` with no one behind it (a close that failed twice, a promise that never settles:
 *   known limits, #4494).
 * Both are counted in time this process was awake ({@link VERIFY_AWAKE_STEP_MAX_SEC}), so a laptop
 * that slept or a clock that jumped does not spend them.
 */
export const VERIFY_BUSY_CAP_SEC = 604_800;
/** How long the server may not answer about the run before the wait gives up. */
export const VERIFY_UNREACHABLE_SEC = 1800;
/** The most one poll counts towards the windows: two poll intervals and one query timeout. */
export const VERIFY_AWAKE_STEP_MAX_SEC = 2 * SIGNAL_POLL_SEC + QUERY_TIMEOUT_MS / 1000;
export const VERIFY_BUSY_ATTEMPTS = 3;
/**
 * A verification that reached no verdict only because a gate's machine-wide
 * mutex stayed held for its whole budget (`reason=mutex-wait`, exit 99) is
 * started again up to this many times (`--mutex-retries`, #3938).
 */
export const DEFAULT_MUTEX_RETRIES = 2;
/** `verify`'s "no verdict was reached" (a SKIP aggregates the run to `error`). */
const NO_VERDICT_EXIT = 99;
/** The first line of a gate's log tail when its mutex never came free (gate-runner.ts MUTEX_WAIT_SKIP_REASON). */
const MUTEX_WAIT_REASON = /^reason=mutex-wait(?:\s|$)/;
/** The run statuses a requeue may follow: the run ended by itself (a mutex-wait SKIP aggregates to `error`). */
const RUN_ENDS = ['passed', 'failed', 'error'];
/** `wait`'s "no session was ever seen" (VerifyExitCode.NOT_STARTED); `wait --verify` still verifies it. */
const NOT_STARTED_EXIT = 21;
/** Exit codes that are a verdict: the gates ran and judged the work. */
export const VERDICT_EXIT_CODES = [0, 20, 21];
/** The verdict could not be tied to the finished work. */
export const UNCONFIRMED_EXIT = 3;
/**
 * Tools whose turn end is not trusted as completion without the signal (3-3,
 * #2605). Matched against the tool the instance runs (`cliToolId`), so a second
 * instance (`antigravity-2`) and an alias of it need the signal too (#3883).
 * Command Code took the easy tier over (#4238): its previous turn's `hook_stop`
 * can win while the contract's turn is still generating (#2429). Antigravity
 * stays, for a run that still has one of its workers. OpenCode V2 waits for the
 * signal too (#4878); OpenCode 1.x (`opencode`) is not matched.
 */
export const SIGNAL_INSTANCES = ['antigravity', 'command-code', 'opencode-v2'];

/**
 * Whether the completion signal is needed before a verdict: `--require-signal`,
 * or an instance of a SIGNAL_INSTANCES tool. The tool is the one the server
 * resolved (`o.cliToolId`); a server that does not name it leaves the instance
 * id, and an id of the form `<tool>-<n>` (the roster's ids) counts as that tool.
 */
export function needsCompletionSignal(o) {
  if (o.requireSignal) return true;
  if (o.cliToolId) return SIGNAL_INSTANCES.includes(o.cliToolId);
  return SIGNAL_INSTANCES.some((tool) => o.instance === tool || String(o.instance).startsWith(`${tool}-`));
}
const EXIT_MEANINGS = {
  0: 'passed',
  20: 'failed',
  21: 'no-work',
  10: 'prompt',
  124: 'timeout',
};

/** The exit status in `file` written with `token`, or null (absent, half-written, or another writer's). */
function readExitFile(file, token) {
  try {
    const match = /^(\S+) (\d+)$/.exec(fs.readFileSync(file, 'utf8').trim());
    return match && match[1] === token ? Number(match[2]) : null;
  } catch {
    return null;
  }
}

/** Stop a watched command: its `sh` wrapper's children first, then the wrapper. */
function stopWatched(pid) {
  spawnSync('pkill', ['-TERM', '-P', String(pid)]);
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // already gone
  }
}

/**
 * Run a command, writing stdout and stderr to `logFile`; returns the exit status.
 *
 * With `watch`, the command runs under `sh` (which writes its exit status next
 * to the log) so this synchronous caller can look around while it runs:
 * `watch()` is asked every `pollMs`, and a truthy answer stops the command
 * (#3587). The exit status is looked for every EXIT_POLL_MS, so watching does
 * not make the wait return later. The status is written with a token of this
 * call (#3883), so an `.exit` left by another attempt, or written by another
 * process to the same name, is never read as this command's status.
 */
export function defaultSpawnToLog(command, args, { cwd, logFile, watch, pollMs = SIGNAL_POLL_SEC * 1000 }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'w');
  try {
    if (!watch) {
      const result = spawnSync(command, args, { cwd, stdio: ['ignore', fd, fd] });
      if (result.error) throw result.error;
      return result.status ?? 1;
    }
    const exitFile = `${logFile}.exit`;
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    fs.rmSync(exitFile, { force: true });
    const child = spawn('sh', ['-c', '"$@"; echo "$CM_WATCHED_EXIT_TOKEN $?" > "$CM_WATCHED_EXIT_FILE"', 'sh', command, ...args], {
      cwd,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, CM_WATCHED_EXIT_FILE: exitFile, CM_WATCHED_EXIT_TOKEN: token },
    });
    child.unref();
    try {
      let sinceWatch = 0;
      for (;;) {
        const status = readExitFile(exitFile, token);
        if (status !== null) return status;
        if (sinceWatch >= pollMs) {
          sinceWatch = 0;
          if (watch()) {
            stopWatched(child.pid);
            return 143;
          }
        }
        defaultSleep(EXIT_POLL_MS);
        sinceWatch += EXIT_POLL_MS;
      }
    } catch (err) {
      // A failing watch must not leave the wait running: it could still go on to verify.
      stopWatched(child.pid);
      throw err;
    } finally {
      fs.rmSync(exitFile, { force: true });
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Run a command and collect its output; `timeoutMs` kills it and throws (ETIMEDOUT) past that bound. */
export function defaultRun(command, args, { cwd, timeoutMs } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...(timeoutMs ? { timeout: timeoutMs, killSignal: 'SIGKILL' } : {}),
  });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/**
 * One WARN line when the checkout holding `dir` is behind the LOCAL
 * origin/develop ref, or null (Issue #4574, invariant N-V). The orchestrate
 * tools run from the operator's primary checkout, which moves only when someone
 * pulls it; S11 generated contracts and ran the monitor from one three commits
 * behind the fix they relied on (#4532). "Behind" is `HEAD..origin/develop`
 * being non-empty (origin/develop is not an ancestor of HEAD); a branch ahead
 * of it is not stale. Never fetches, never throws (N-F): no git, no repository,
 * no ref or a failing call is null, so the caller's exit code does not change.
 * The same rule and words as ml_stale_checkout_warning in
 * .claude/skills/orchestrate-monitor/scripts/monitor-lib.sh. Null under vitest
 * (`env.VITEST`): a test run must not depend on how far the developer's own
 * origin/develop has moved.
 *
 * @param {string} dir
 * @param {{ tool: string, run?: typeof defaultRun, env?: NodeJS.ProcessEnv }} options
 * @returns {string | null}
 */
export function staleCheckoutWarning(dir, { tool, run = defaultRun, env = process.env }) {
  if (env.VITEST) return null;
  try {
    const behind = run('git', ['-C', dir, 'rev-list', '--count', 'HEAD..refs/remotes/origin/develop']);
    const count = behind.status === 0 && /^\d+$/.test(behind.stdout.trim()) ? Number(behind.stdout.trim()) : 0;
    if (count === 0) return null;
    const short = (rev, fallback) => {
      const r = run('git', ['-C', dir, 'rev-parse', '--short', rev]);
      return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : fallback;
    };
    return (
      `${tool}: WARN this checkout is behind origin/develop by ${count} commit(s) ` +
      `(HEAD ${short('HEAD', 'HEAD')}, origin/develop ${short('refs/remotes/origin/develop', 'origin/develop')}) — ` +
      'the tools run here may be stale; update it (git pull --ff-only origin develop). Compared with the local ref; nothing was fetched'
    );
  } catch {
    return null;
  }
}

function defaultSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The gates of a log, each id once: a failing gate's echoed body may hold `GATE …` lines of its own (#3928). */
function logGates(log) {
  const gates = [];
  for (const match of log.matchAll(/^GATE (\S+) ([A-Z]+)\b.*$/gm)) {
    if (gates.some((g) => g.id === match[1])) continue;
    gates.push({ id: match[1], label: match[2], contract: match[0].endsWith(' [contract]') });
  }
  return gates;
}

const GATE_LABELS = { passed: 'PASS', failed: 'FAIL', timeout: 'TIMEOUT', skipped: 'SKIP', error: 'ERROR' };

/** The gates of the stored run (verify-runner.ts gateLabel), the same source as {@link verifyTiming} (#3928). */
function storedGates(rows) {
  const gates = [];
  for (const row of rows) {
    const status = String(row.status ?? '');
    const flaky = /^\[flaky\] runs=\d+ outcome=flaky\b/m.test(typeof row.logTail === 'string' ? row.logTail : '');
    gates.push({
      id: row.gateId,
      label: flaky ? 'FLAKY' : (GATE_LABELS[status] ?? status.toUpperCase()),
      contract: row.source === 'contract',
    });
  }
  return gates;
}

/**
 * The verdict lines of a `wait --verify` / `verify` log, folded into one line.
 * Reads `GATE <id> <LABEL> … [contract]`, `RESULT <status>` and
 * `Completed: … (basis=…)` (src/cli/utils/verify-runner.ts, src/cli/commands/wait.ts).
 * A gate the contract defined is listed as `<id>@contract`: its command is the
 * contract's, not verify.yaml's, so nothing outside this task may lean on it.
 * With `view` (the stored run, as {@link verifyTiming} reads) the gates come from it,
 * else from the log, each id once (#3928).
 *
 * @param {string} log
 * @param {number} exitCode
 * @param {{ gates?: Array<Record<string, unknown>> } | null} [view]
 */
export function summarizeVerdict(log, exitCode, view = null) {
  const gates = Array.isArray(view?.gates) ? storedGates(view.gates) : logGates(log);
  const result = [...log.matchAll(/^RESULT (\S+)/gm)].pop()?.[1] ?? null;
  const basis = [...log.matchAll(/^Completed: \S+ \(basis=([^),\s]+)/gm)].pop()?.[1] ?? null;
  const name = (g) => (g.contract ? `${g.id}@contract` : g.id);
  // A gate counts as passed when it passed or was retried into a pass (FLAKY on a `passed` run).
  const isPassed = (g) => g.label === 'PASS' || (g.label === 'FLAKY' && result === 'passed');
  const passed = gates.filter(isPassed).map(name);
  const failed = gates.filter((g) => !isPassed(g)).map((g) => `${name(g)}:${g.label}`);
  const meaning = EXIT_MEANINGS[exitCode] ?? 'error';
  const line =
    `exit=${exitCode}(${meaning}) result=${result ?? '-'} basis=${basis ?? '-'} ` +
    `passed=${passed.join(',') || '-'} failed=${failed.join(',') || '-'}`;
  return { exitCode, meaning, result, basis, passed, failed, line };
}

/**
 * What the env-clean gate listed as added or removed (src/lib/verification/env-clean-gate.ts
 * formatEnvCleanReport), as `<probe>:<sign><name>`, from the stored run or else the gate's part
 * of the log. Not the worker's own (`[self]`) and not the excused task session (#4148).
 * The name is everything up to the owner (#4162: `My Tests` and `My Photos` are two entries); only
 * `listeners` writes a detail after its key (`tcp/3000 node pid=1`), and its key has no space.
 * What this returns goes to a note and a candidate line, never to the verdict.
 *
 * @param {string} log
 * @param {{ gates?: Array<Record<string, unknown>> } | null} [view]
 * @returns {string[]}
 */
export function envCleanItems(log, view = null) {
  const gate = Array.isArray(view?.gates) ? view.gates.find((row) => row.gateId === 'env-clean') : null;
  const report = typeof gate?.logTail === 'string' ? gate.logTail : (/^GATE env-clean [^\n]*\n((?:(?!GATE )[^\n]*\n?)*)/m.exec(log)?.[1] ?? '');
  const items = [];
  let probe = null;
  for (const line of report.split('\n')) {
    const header = /^ {2}(\S+) (\S+) \(/.exec(line);
    if (header) probe = header[2] === 'VIOLATED' ? header[1] : null;
    const change = /^ {4}([+-]) (.+) \[([^\]]+)\]$/.exec(line);
    if (!probe || !change || change[3] === 'self' || change[3].startsWith('task session')) continue;
    const name = probe === 'listeners' ? change[2].split(' ')[0] : change[2];
    const item = `${probe}:${change[1]}${name}`;
    if (!items.includes(item)) items.push(item);
  }
  return items;
}

/** A gate's `[timing]` marker (src/lib/verification/gate-runner.ts timingMarker): its log tail's last line. */
const TIMING_MARKER = /(?:^|\n)\[timing\] queue=(\d+(?:\.\d+)?)s mutex=(\d+(?:\.\d+)?)s run=(\d+(?:\.\d+)?)s\s*$/;
/** A retried gate's both runs (`[flaky] … duration=45.0s,44.0s …`, gate-runner.ts FLAKY_LOG_PREFIX). */
const FLAKY_DURATIONS = /^\[flaky\] runs=\d+ outcome=\S+ exit=\S+ duration=(\S+) verdict=\S+$/m;
/** `12.3s`, or a retried gate's `45.0s,44.0s`. */
const DURATIONS = /^\d+(?:\.\d+)?s(?:,\d+(?:\.\d+)?s)*$/;
const sumSeconds = (text) => text.split(',').reduce((sum, d) => sum + Number(d.slice(0, -1)), 0);
const splitOf = (queue, mutex, execution) => ({
  queueSec: Math.round(queue),
  mutexSec: Math.round(mutex),
  runSec: Math.round(execution),
});

/**
 * The waits and the execution of a verification, as the optional `queueSec` /
 * `mutexSec` / `runSec` of a run-log.mjs record (Issue #3909).
 *
 * From the run itself (`view`, `verify show <id> --json` of the run
 * {@link runIdOf} names): each gate's stored log tail and duration, so nothing
 * a gate printed can be read as another gate (#3909 review 3). A gate with the
 * `[timing]` marker (#3884) adds its three numbers — a mutex-wait SKIP
 * included, whose GATE line shows only the reason (review 1); any other gate
 * waited for nothing and adds its duration to `run` only (a retried gate both
 * runs, a TIMEOUT its budget — review 2).
 *
 * `{}` (nothing to write, the record reads as before) when the run could not
 * be read — the CLI's text is never parsed instead: a failing gate's log is
 * echoed there unprefixed, and a `GATE …` line inside it would be counted —
 * and when no gate has the marker: a server older than it, or a run in which
 * nothing waited, has no split to report.
 *
 * @param {{ gates?: Array<{ durationMs?: number | null, logTail?: string | null }> } | null} view
 * @returns {{ queueSec?: number, mutexSec?: number, runSec?: number }}
 */
export function verifyTiming(view, earlier = []) {
  // `earlier`: the runs of the same verification that a mutex wait sent back (#3938); their waits are this one's too.
  const total = { queue: 0, mutex: 0, execution: 0, timed: false };
  for (const one of [...earlier, view]) {
    if (!Array.isArray(one?.gates)) continue;
    const t = runTiming(one.gates);
    total.queue += t.queue;
    total.mutex += t.mutex;
    total.execution += t.execution;
    total.timed ||= t.timed;
  }
  return total.timed ? splitOf(total.queue, total.mutex, total.execution) : {};
}

/** The unrounded split of one run's stored gates; `timed` says a gate had the marker. */
function runTiming(gates) {
  let queue = 0;
  let mutex = 0;
  let execution = 0;
  let timed = false;
  for (const gate of gates) {
    const tail = typeof gate.logTail === 'string' ? gate.logTail : '';
    const marker = TIMING_MARKER.exec(tail);
    if (marker) {
      timed = true;
      queue += Number(marker[1]);
      mutex += Number(marker[2]);
      execution += Number(marker[3]);
      continue;
    }
    const flaky = FLAKY_DURATIONS.exec(tail)?.[1];
    if (flaky && DURATIONS.test(flaky)) execution += sumSeconds(flaky);
    else if (typeof gate.durationMs === 'number') execution += gate.durationMs / 1000;
  }
  return { queue, mutex, execution, timed };
}

/**
 * Whether a stored run reached no verdict only because of mutex waits (#3938):
 * at least one gate SKIPped with `reason=mutex-wait` on the first line of its
 * stored log tail, and every other gate passed. Any other SKIP (a cancel, the
 * primary-checkout guard), a FAIL, a TIMEOUT or an ERROR is not — and neither
 * is a run that could not be read (null): the reason is never taken from the
 * CLI's GATE lines (#3928). Nor is a run that ended other than passed /
 * failed / error: a run cancelled while its last gate, past the mutex wait,
 * took its slot back keeps that gate's mutex-wait SKIP but is `cancelled`
 * (gate-runner.ts runGates), and a cancel is not to be undone (#3938 review 1).
 */
export function mutexWaitOnly(view) {
  if (!Array.isArray(view?.gates) || !RUN_ENDS.includes(view.status)) return false;
  let waited = 0;
  for (const gate of view.gates) {
    const status = String(gate?.status ?? '');
    if (status === 'passed') continue;
    if (status !== 'skipped') return false;
    const first = (typeof gate.logTail === 'string' ? gate.logTail : '').split('\n')[0];
    if (!MUTEX_WAIT_REASON.test(first)) return false;
    waited += 1;
  }
  return waited > 0;
}

/** The log of try `k` of a verification: the first keeps `logFile`, the others `<log>.try<k>.log` (#3938). */
export function tryLogFile(logFile, attempt) {
  return attempt === 1 ? logFile : `${logFile.replace(/\.log$/, '')}.try${attempt}.log`;
}

/**
 * The return line #4532 asks for — one definition for every reader in this
 * repository (#4532 review): wait-verify's completion signal and launch-worker's
 * shape-outside report. Its sha is 7-40 hex, the same as `IMPL_COMPLETED
 * head=<sha>`; a 1-character token is not a DONE anywhere. It is matched against a
 * row AFTER `normalizePaneLine` (S10), so it is anchored at the row's head with
 * no blanks: a reply marker and two blanks before `DONE:` is not a DONE here, as
 * it is not one for the monitor.
 */
export const DONE_LINE_HEAD = 'DONE:';
export const DONE_LINE_VERDICT = 'verify exit';
export const DONE_LINE_RE = buildDoneLineRe(DONE_LINE_HEAD, DONE_LINE_VERDICT);

/** The return line the goal asks for, with the `<sha>` / `<n>` placeholders: `DONE: #<issue> <sha> verify exit <n>`. */
export function doneLineForm(issue) {
  return `${DONE_LINE_HEAD} #${issue} <sha> ${DONE_LINE_VERDICT} <n>`;
}

/**
 * The one builder of DONE_LINE_RE (#4653): `<head> #<N> <sha> <verdict> <n>`, the
 * blank class `[ \t]` throughout (between the verdict's words too), as before and
 * as the monitor. DONE_LINE_HEAD / DONE_LINE_VERDICT are also what the goal
 * template's return line is filled from (contract.mjs), so the line a worker is
 * asked to print and the shape the readers accept have one source — the goal used
 * to spell the line out itself (#4574 drifted the two). The words are not changed:
 * monitor-lib.sh `ML_DONE_LINE_RE`, the replies already recorded and the docs read
 * them as they are.
 */
function buildDoneLineRe(head, verdict) {
  const blank = '[ \\t]';
  const words = (text) => text.split(' ').map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(`${blank}+`);
  return new RegExp(`^${words(head)}${blank}+#[0-9]+${blank}+([0-9a-f]{7,40})${blank}+${words(verdict)}${blank}+[0-9]+${blank}*$`);
}

/**
 * The shape-outside ending, `IMPL_COMPLETED[ head=<hex>]`, after
 * `normalizePaneLine` — the one pattern returnLineOf and hasCompletionSignal
 * share, with the same blank class (`[ \t]`) as DONE_LINE_RE and the monitor
 * (#4532 review P3-3: the signal used `\s`, so a CR or a full-width space read
 * differently there). hasCompletionSignal counts a named head only when it is
 * 7-40 hex, as before.
 */
export const IMPL_COMPLETED_LINE_RE = /^IMPL_COMPLETED(?:[ \t]+head=([0-9a-f]+))?[ \t]*$/;

/**
 * The reply markers — ONE piece of data for every reader (#4532 review P2-1,
 * invariant M1): `.claude/skills/orchestrate-monitor/scripts/reply-markers.tsv`,
 * the same file monitor-lib.sh reads. One marker per line, TAB-separated
 * `tool platform marker source`; `#` lines are comments. A missing or empty
 * file throws: a reader with no markers would silently miss every one-line reply.
 */
export const REPLY_MARKERS_FILE = fileURLToPath(
  new URL('../../.claude/skills/orchestrate-monitor/scripts/reply-markers.tsv', import.meta.url),
);

/**
 * @param {string} [file]
 * @returns {Array<{ tool: string, platform: string, marker: string, source: string }>}
 */
export function readReplyMarkers(file = REPLY_MARKERS_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`cannot read the reply markers (${file}): ${error.message}`);
  }
  const rows = text
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => {
      const [tool, platform, marker, source] = line.split('\t');
      return { tool, platform, marker, source };
    })
    .filter((row) => row.marker);
  if (rows.length === 0) throw new Error(`no reply markers in ${file}`);
  return rows;
}

/**
 * The row normalization over a given marker set (`normalizePaneLine` is this
 * over reply-markers.tsv).
 *
 * @param {string[]} markers
 * @returns {(row: string) => string}
 */
export function makePaneLineNormalizer(markers) {
  const escape = (m) => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const set = [...new Set(markers)].filter(Boolean);
  // No marker set strips nothing (never an empty alternation, which would eat a blank).
  const head = set.length ? new RegExp(`^(?:${set.map(escape).join('|')})[ \\t]`) : /(?!)/;
  return (row) =>
    row
      .replace(/\\u001[bB]\[[0-9;]*[a-zA-Z]/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
      .replace(/\\u00[aA]0/g, ' ')
      .replace(/\u00a0/g, ' ')
      .replace(/^([\s\S]*?[^ \t])[ \t]{2,}│[\s\S]*$/, '$1')
      .replace(/[ \t]+$/, '')
      .replace(/^[ \t]+/, '')
      .replace(head, '');
}

let defaultNormalizer = null;

/**
 * One pane row as every head-anchored reader matches it (#4532 S10, review r4
 * P1-B) — the JS copy of monitor-lib.sh's row normalization (`ml_pane_line`;
 * the comment there has the reasons), pinned to the same answers by
 * tests/unit/skills/orchestrate-monitor/pane-line-agreement-4532.test.ts:
 *   1. ANSI (CSI, raw or JSON-escaped) and the non-breaking space, as
 *      `ml_strip_ansi` does;
 *   2. the right-hand panel — from the first `│` that follows text and two or
 *      more blanks, to the end of the row (claude 2.1.330's diff panel:
 *      `DONE: … exit 0      │ src/x.ts +12 -3`);
 *   3. the blanks at both ends;
 *   4. ONE reply marker at the head — the set is reply-markers.tsv, read by
 *      `readReplyMarkers` and nothing else — and the one blank after it, so a
 *      one-line reply `<marker> DONE: …` is read like the same line on its own
 *      row (lead r1). Nothing else is a marker (the composer's prompt glyph,
 *      the echo's, `│`, `-`), only one is stripped, and nothing is trimmed
 *      after it.
 *
 * @param {string} row
 * @returns {string}
 */
export function normalizePaneLine(row) {
  defaultNormalizer ??= makePaneLineNormalizer(readReplyMarkers().map((r) => r.marker));
  return defaultNormalizer(row);
}

/**
 * The newest ending in a pane's rows, read the way the monitor reads it
 * (monitor-lib.sh `ml__return_line_scan`): each row normalized, then a DONE of
 * DONE_LINE_RE's shape, `WAIT:` / `STOP:` at the head, or `IMPL_COMPLETED` —
 * the shape-outside ending. The line is the normalized row.
 *
 * @param {string} text rows separated by `\n`
 * @returns {{ kind: 'DONE' | 'WAIT' | 'STOP' | 'SHAPE_OUTSIDE' | 'none', line: string }}
 */
export function returnLineOf(text) {
  let found = { kind: 'none', line: '' };
  for (const line of text.split('\n').map(normalizePaneLine)) {
    if (DONE_LINE_RE.test(line)) found = { kind: 'DONE', line };
    else if (/^WAIT:/.test(line)) found = { kind: 'WAIT', line };
    else if (/^STOP:/.test(line)) found = { kind: 'STOP', line };
    else if (IMPL_COMPLETED_LINE_RE.test(line)) found = { kind: 'SHAPE_OUTSIDE', line };
  }
  return found;
}

/**
 * Whether a pane (or a reply) shows the completion signal on a line of its own
 * (3-3: the goal text also contains the word). A signal that names its HEAD
 * (`IMPL_COMPLETED head=<sha>`) counts only for that HEAD when `head` is given
 * (#3883); the bare line the goal asks for counts as before, unless
 * `requireHead` (a pane read with a task known: only a line naming its HEAD).
 *
 * Since #4532 the goal asks for a return line instead — `DONE: #<N> <sha>
 * verify exit <n>` — and `IMPL_COMPLETED` is a shape-outside ending. The reader
 * is not removed (a task sent before #4532 is still waiting on it): a `DONE:`
 * line counts by the same rule, its `<sha>` being the HEAD it names, and a line
 * that names another HEAD is not this one's.
 *
 * @param {string} pane
 * @param {{ head?: string, requireHead?: boolean }} [options]
 */
export function hasCompletionSignal(pane, { head, requireHead = false } = {}) {
  // Each row through the one normalization (#4532 S10): a signal row with
  // claude's diff panel to its right is read by its left column.
  return pane
    .split('\n')
    .map(normalizePaneLine)
    .some((line) => {
      const legacy = IMPL_COMPLETED_LINE_RE.exec(line);
      if (legacy) {
        if (!legacy[1]) return !requireHead;
        if (legacy[1].length < 7 || legacy[1].length > 40) return false;
        return !head || head.startsWith(legacy[1]);
      }
      // `DONE: #<N> <sha> verify exit <n>` — the return line #4532 asks for. Its
      // sha names the HEAD, as `IMPL_COMPLETED head=<sha>` does.
      const done = DONE_LINE_RE.exec(line);
      if (!done) return false;
      return !head || head.startsWith(done[1]);
    });
}

/**
 * The id of the verification run one `verify` call's log started — its FIRST
 * `Verifying: <wt> (run <id>)` — or null. The one rule for which run a log is
 * about: the timing, the completion check and the record's `run=` all take it
 * (#3909 review).
 *
 * The first, because the log holds one CLI call (defaultSpawnToLog opens it
 * `w`; a refused start prints no `Verifying:`) and the CLI prints that line
 * before any gate: a later one can only be a failing gate's own log, echoed
 * unprefixed under its GATE line. A log without such an echo has one line, so
 * the first is the last that was read before.
 */
export function runIdOf(log) {
  return /^Verifying: \S+ \(run (\d+)\)/m.exec(log)?.[1] ?? null;
}

/**
 * The run that kept a verification from starting (`already in progress`, the
 * verify route's 409, src/cli/utils/verify-runner.ts), as `{ runId }` (null
 * when the message does not name it), or null when the log is not that.
 */
export function busyRunOf(log) {
  const match = /A verification run is already in progress for '[^']*'(?: \(run (\d+)\))?/.exec(log);
  return match ? { runId: match[1] ?? null } : null;
}

function git(run, worktree, args) {
  const { status, stdout, stderr } = run('git', ['-C', worktree, ...args]);
  if (status !== 0) throw new Error(`git ${args.join(' ')} failed in ${worktree}: ${stderr.trim()}`);
  return stdout;
}

function readJson(run, cli, args, cwd) {
  const out = run(cli, args, { cwd });
  if (out.status !== 0) return null;
  try {
    return JSON.parse(out.stdout);
  } catch {
    return null;
  }
}

/**
 * One verification run by the id it printed (`verify show <id> --json`), or
 * null. Not the worktree's newest run (`history --limit 1`): after this run
 * ended another may have started, and its start time is not this verdict's
 * (#3883 H-5). A run of another worktree is not this one either.
 */
function readRun(run, cli, wt, runId, cwd) {
  if (!runId) return null;
  const shown = querySafely(run, cli, ['verify', 'show', String(runId), '--json'], cwd);
  const view = shown?.run ?? shown;
  return view && String(view.id) === String(runId) && (!view.worktreeId || view.worktreeId === wt) ? view : null;
}

/** Epoch ms the verification run `runId` started, or null. */
function runStart(run, cli, wt, runId, cwd) {
  const started = Date.parse(readRun(run, cli, wt, runId, cwd)?.startedAt);
  return Number.isFinite(started) ? started : null;
}

/**
 * A side query's JSON, or null. Bounded by QUERY_TIMEOUT_MS and never throws:
 * these checks are fail-open, and neither the wait nor its timeout may hang on them.
 */
function querySafely(run, cli, args, cwd) {
  try {
    const out = run(cli, args, { cwd, timeoutMs: QUERY_TIMEOUT_MS });
    if (out.status !== 0) return null;
    return JSON.parse(out.stdout);
  } catch {
    return null;
  }
}

/**
 * The instance id the server resolves `--instance` to (#3587 review 2-3): the
 * route `wait`, `capture` and `send` resolve through (primary anchor, then
 * roster id, then alias — exact before case-insensitive, ambiguity refused).
 * No rule of its own here.
 *
 * Asked through `--cli`, the CLI every other call of this script uses
 * (#3633 A): it decides the server from `.env`, `CM_BIND` and HTTPS, and a
 * wrapper given as `--cli` may change all of that, so a fixed `dist/` with this
 * process's environment could resolve against another server than the wait.
 *
 * @param {string} wt
 * @param {string} selector
 * `withTool` also returns the tool the instance runs (`cliToolId`), which
 * decides whether the completion signal is needed (#3883).
 *
 * @param {{ cwd?: string, cli?: string, run?: typeof defaultRun, withTool?: boolean }} [options]
 * @returns {{ instanceId: string, cliToolId?: string } | { error: string }}
 */
export function defaultResolveTarget(wt, selector, { cwd, cli = 'commandmatedev', run = defaultRun, withTool = false } = {}) {
  return resolveInstanceThroughCli(run, cli, wt, selector, { cwd, timeoutMs: QUERY_TIMEOUT_MS, withTool });
}

/** The instance a task was sent to: its instance id, or the agent's primary instance. */
const taskInstance = (task) => task.instanceId ?? task.cliToolId;

/**
 * The task this call is about, as `{ id, createdAt, found }` (createdAt in epoch
 * ms): `--task` when given, otherwise the instance's newest task created by the
 * start of this call (so a list first read after the call started does not take
 * a newer contract for the old one). `found` says the ledger shows it; a task
 * missing from the list (or no task at all) is dated by the start of this call.
 */
export function baselineTask(tasks, instance, taskId, startedMs) {
  const list = Array.isArray(tasks) ? tasks : [];
  const own = taskId
    ? list.find((t) => t?.id === taskId)
    : list.find((t) => t && taskInstance(t) === instance && !(Date.parse(t.createdAt) > startedMs));
  const createdAt = own ? Date.parse(own.createdAt) : NaN;
  return {
    id: taskId ?? own?.id ?? null,
    createdAt: Number.isFinite(createdAt) ? createdAt : startedMs,
    found: Boolean(own),
  };
}

/**
 * The newest task of the same instance created after `baseline`, or null (#3587).
 * A second contract sent to the worktree is such a task: the turn end the wait
 * reads then belongs to it, not to the baseline. While the baseline is in the
 * list, the list's order (created_at, then insertion) decides, so a task created
 * in the same millisecond after it still counts; otherwise creation times do.
 */
export function newerTask(tasks, instance, baseline) {
  if (!Array.isArray(tasks)) return null;
  const at = tasks.findIndex((t) => t?.id === baseline.id);
  const sameInstance = (t) => t && t.id !== baseline.id && taskInstance(t) === instance;
  if (at >= 0) return tasks.slice(0, at).find(sameInstance) ?? null;
  for (const task of tasks) {
    if (!sameInstance(task)) continue;
    const createdAt = Date.parse(task.createdAt);
    if (Number.isFinite(createdAt) && createdAt > baseline.createdAt) return task;
  }
  return null;
}

/** The worktree's tasks, newest first, or null when they cannot be read (the check is then skipped). */
function readTasks(run, cli, wt, cwd) {
  const tasks = querySafely(run, cli, ['task', 'list', wt, '--limit', String(TASK_LIST_LIMIT), '--json'], cwd);
  return Array.isArray(tasks) ? tasks : null;
}

/** One task by id (`task show --json`), or null when it cannot be read. */
function readTask(run, cli, taskId, cwd) {
  const detail = querySafely(run, cli, ['task', 'show', taskId, '--json'], cwd);
  const task = detail?.task;
  return task && task.id === taskId ? task : null;
}

const CONTRACT_CHANGED_MESSAGE = '契約のファイルが task の作成の後に変わった。task を作り直して verify';
const UNIT_REASON_LINE = /^(?:- )?【全体の unit】(setup|rename|shared-meaning):(.*)$/;

/** `verify.gates` as the task stores it: absent/null is all gates, entries kept as stored. */
function contractGatesOf(verify) {
  const gates = verify && typeof verify === 'object' ? verify.gates : undefined;
  if (gates === undefined || gates === null) return null;
  return Array.isArray(gates) ? [...gates] : gates;
}

/** `scope` as the contract parser keeps it: allow and deny lists, missing entries empty, values as stored. */
function contractScopeOf(scope) {
  const list = (value) => {
    if (value === undefined || value === null) return [];
    return Array.isArray(value) ? [...value] : value;
  };
  if (scope === undefined || scope === null) return { allow: [], deny: [] };
  if (typeof scope !== 'object' || Array.isArray(scope)) return scope;
  return { allow: list(scope.allow), deny: list(scope.deny) };
}

/** The contract file inside the worktree (by its real path), or null when absent, unreadable, outside or not a YAML mapping. */
function readContractYaml(worktree, contractPath) {
  if (typeof contractPath !== 'string' || contractPath.trim() === '') return null;
  try {
    const inputRoot = path.resolve(worktree);
    const file = path.resolve(inputRoot, contractPath);
    const realRoot = fs.realpathSync(worktree);
    const real = fs.realpathSync(file);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
    const parsed = YAML.parse(fs.readFileSync(real, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Whether the worktree's verify.yaml declares the `unit` gate. */
function declaresUnitGate(worktree) {
  try {
    const gates = YAML.parse(fs.readFileSync(path.join(worktree, '.commandmate', 'verify.yaml'), 'utf8'))?.gates;
    return Array.isArray(gates) && gates.some((gate) => gate?.id === 'unit');
  } catch {
    return false;
  }
}

/** One task by id with its contract, reread a limited number of times when the answer fails or has no contract. */
function readTaskForCheck(run, cli, taskId, cwd, sleep) {
  for (let attempt = 1; attempt <= START_TASK_ATTEMPTS; attempt++) {
    const task = readTask(run, cli, taskId, cwd);
    if (task && task.contract && typeof task.contract === 'object' && !Array.isArray(task.contract)) {
      return task;
    }
    if (attempt < START_TASK_ATTEMPTS) sleep?.(START_TASK_RETRY_MS);
  }
  return null;
}

/**
 * Judge whether the reason has body text, returning an object `{ ok, lineSeparator }`
 * on the original string before trim: line separators are refused, and after the
 * reference is removed, bracket and quote characters and whitespace (fullwidth too)
 * are all removed.
 */
export function judgeUnitReasonBody(why) {
  if (typeof why !== 'string') return { ok: false, lineSeparator: null };
  const separator = /[\r\n\u2028\u2029\u0085]/.exec(why);
  if (separator) {
    const code = separator[0].codePointAt(0);
    const lineSeparator =
      code === 0x2028 || code === 0x2029 || code === 0x85
        ? `U+${code.toString(16).toUpperCase().padStart(4, '0')}`
        : 'CR/LF';
    return { ok: false, lineSeparator };
  }
  const body = why
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/ci-merge\.md 6-1-1(?: ?「[^」]*」)?/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/[\s\u3000（）()「」『』\[\]【】"']/g, '');
  return { ok: body.length > 0, lineSeparator: null };
}

/** Whether the goal has its own `【全体の unit】<kind>: <why>` line (optional leading `- `). */
function goalHasUnitReason(goal) {
  if (typeof goal !== 'string') return false;
  return goal.split('\n').some((line) => {
    const match = UNIT_REASON_LINE.exec(line);
    return Boolean(match && judgeUnitReasonBody(match[2]).ok);
  });
}

/**
 * Hold the task's stored contract to its contract file and to the reason line
 * (Issue #4875). Returns 2 when the verification must not run, else null.
 */
function taskContractProblem({ task, worktree, error, taskId }) {
  const contract = task.contract;
  const taskGates = contractGatesOf(contract?.verify);
  const taskScope = contractScopeOf(contract?.scope);
  const parsed = readContractYaml(worktree, task.contractPath);
  if (parsed === null) {
    const shown =
      typeof task.contractPath === 'string' && task.contractPath.trim() !== '' ? task.contractPath : '-';
    error(
      `wait-verify: note: task ${taskId}: contractPath (${shown}) を照らせない（無い・読めない・yaml でない）— 契約のファイルを比べずに verify する`
    );
  } else {
    const fileGates = contractGatesOf(parsed.verify);
    const fileScope = contractScopeOf(parsed.scope);
    const gatesDiffer = !isDeepStrictEqual(taskGates, fileGates);
    const scopeDiffer = !isDeepStrictEqual(taskScope, fileScope);
    if (gatesDiffer || scopeDiffer) {
      const details = [];
      if (gatesDiffer) details.push(`verify.gates task=${JSON.stringify(taskGates)} file=${JSON.stringify(fileGates)}`);
      if (scopeDiffer) details.push(`scope task=${JSON.stringify(taskScope)} file=${JSON.stringify(fileScope)}`);
      error(`wait-verify: task ${taskId}: ${CONTRACT_CHANGED_MESSAGE} (${details.join('; ')})`);
      return 2;
    }
  }
  const goal =
    typeof task.goal === 'string' ? task.goal : typeof contract?.goal === 'string' ? contract.goal : '';
  const definitions = Array.isArray(contract?.verify?.gateDefinitions) ? contract.verify.gateDefinitions : [];
  const definesUnit = definitions.some((gate) => gate?.id === 'unit');
  const selectsUnit = Array.isArray(taskGates)
    ? taskGates.includes('unit')
    : taskGates === null && (definesUnit || declaresUnitGate(worktree));
  if (selectsUnit && !goalHasUnitReason(goal)) {
    error(
      `wait-verify: task ${taskId}: gates に unit があるが goal に「【全体の unit】」が無い。task を作り直して verify (ci-merge.md 6-1-1)`
    );
    return 2;
  }
  return null;
}

/** The reason recorded after `unconfirmed:` when a newer task took over the worktree. */
export function supersededReason(newer, baseline) {
  return `a newer task ${newer.id} was created for this instance after task ${baseline.id ?? '-'}`;
}

/**
 * Turn Auto-Yes off and read it back, retrying. Asked on every call — a failure
 * on one call is not remembered as "done" by the next.
 *
 * A read-back that fails (capture exits non-zero, or its JSON does not parse)
 * is not "off" (#3883 H-7): the disable may well have worked, but nothing
 * confirmed it. It is asked again, and `unknown` if no read ever answers.
 *
 * @returns {'off' | 'NOT-disabled' | 'unknown'}
 */
export function disableAutoYes({ run, sleep, cli, wt, instance, cwd, error }) {
  let last = '';
  let outcome = 'NOT-disabled';
  for (let attempt = 1; attempt <= AUTO_YES_ATTEMPTS; attempt++) {
    const off = run(cli, ['auto-yes', wt, '--disable', '--instance', instance], { cwd });
    if (off.status === 0) {
      const state = readJson(run, cli, ['capture', wt, '--instance', instance, '--json'], cwd);
      // `autoYes` is absent when the session is not running; only `enabled: true` is "still on".
      if (state !== null && typeof state === 'object' && state.autoYes?.enabled !== true) return 'off';
      outcome = state === null || typeof state !== 'object' ? 'unknown' : 'NOT-disabled';
      last = outcome === 'unknown' ? 'the state could not be read back after --disable' : 'still enabled after --disable';
    } else {
      outcome = 'NOT-disabled';
      last = (off.stderr || off.stdout).trim();
    }
    if (attempt < AUTO_YES_ATTEMPTS) sleep(2000);
  }
  error(
    outcome === 'unknown'
      ? `WARNING: auto-yes for ${wt} (${instance}) is unknown: ${last} (after ${AUTO_YES_ATTEMPTS} attempts)`
      : `WARNING: auto-yes --disable failed for ${wt} (${instance}): ${last} (after ${AUTO_YES_ATTEMPTS} attempts)`
  );
  return outcome;
}

/**
 * One look for this task's completion signal (see {@link awaitCompletionSignal}):
 * the result to return when it is seen, else null.
 */
function signalSeen({ run, o, cwd, since, sinceIso }) {
  const head = git(run, o.worktree, ['rev-parse', 'HEAD']).trim();
  const replied = sinceIso
    ? querySafely(run, o.cli, ['reply', o.wt, '--instance', o.instance, '--since', sinceIso, '--json'], cwd)
    : null;
  const reply = typeof replied?.reply === 'string' ? replied.reply : null;
  if (reply !== null) {
    return hasCompletionSignal(reply, { head }) ? { seen: true, head, note: 'signal=seen(reply)' } : null;
  }
  // The whole squeezed frame, not a `--tail` window (#4315): a pane drawn from
  // the top keeps rows that are not blank (a border's `│` after 110 spaces)
  // below the transcript, and a window of the last 40 held only those and
  // the composer while the signal sat on row 305. The checks below, not the
  // window, are what tie a line to this task.
  const pane = run(o.cli, ['capture', o.wt, '--instance', o.instance, '--pane'], { cwd });
  const screen = pane.status === 0 ? pane.stdout : '';
  if (!sinceIso) {
    return hasCompletionSignal(screen, { head }) ? { seen: true, head, note: 'signal=seen signal-task=unknown' } : null;
  }
  if (!hasCompletionSignal(screen, { head, requireHead: true })) return null;
  // The line names this HEAD; it is this task's when this HEAD is a commit of this task.
  const committedAt = Date.parse(git(run, o.worktree, ['log', '-1', '--format=%cI', head]).trim());
  return Number.isFinite(committedAt) && committedAt >= since ? { seen: true, head, note: 'signal=seen(pane,head)' } : null;
}

/**
 * Wait until the completion signal of this task is seen (3-3, #2605), and
 * name the HEAD it was seen at (#3883 H-6). With a task to date it by
 * (`since`: the task's creation), a signal is this task's only when
 *   - it is in this task's reply (`reply --since <task start> --json`: the
 *     transcript turns of the instance from the task's creation on), or
 *   - the reply has nothing (`reply: null` — no reply yet, or none written)
 *     or cannot be read, and the pane shows `IMPL_COMPLETED head=<sha>` naming
 *     the current HEAD, committed at or after the task was created: a commit
 *     of this task that an earlier task's line cannot name.
 * A bare `IMPL_COMPLETED` on the pane is not enough with a task known: the
 * line of an earlier task stays on the screen, and a turn of this task that
 * ended mid-work (`schedule`, a stop hook) does not make it this task's.
 * Nothing that ties the line to the task is "not yet", until --signal-timeout.
 * A signal that names its HEAD must name the current one. A newer task seen
 * after the reads wins over a signal they found (#4315 review). With no task to
 * date it by (`since` null: the ledger does not show the task), the pane line
 * is taken as before and noted `signal-task=unknown`.
 *
 * @returns {{ seen: true, head: string, note: string } | { seen: false, reason: string }}
 */
export function awaitCompletionSignal({ run, sleep, now, o, cwd, since, supersededBy }) {
  const deadline = now().getTime() + Number(o.signalTimeout) * 1000;
  const sinceIso = typeof since === 'number' ? new Date(since).toISOString() : null;
  for (;;) {
    const found = signalSeen({ run, o, cwd, since, sinceIso });
    // Asked after the reads, and before a signal is taken (#4315 review): a
    // task created while the reply or the pane was read makes the line the
    // older task's, whichever of the three ways it was seen.
    const newer = supersededBy?.();
    if (newer) return { seen: false, reason: newer };
    if (found) return found;
    if (now().getTime() >= deadline) return { seen: false, reason: `no IMPL_COMPLETED line within ${o.signalTimeout}s` };
    sleep(SIGNAL_POLL_SEC * 1000);
  }
}

/**
 * From when a completion signal counts as this attempt's (epoch ms), or null
 * when nothing dates it. The task's creation, as before; after a
 * re-instruction (`--after-reinstruct`, 3-4) not before the re-instruction was
 * sent (#4238 review): the task is the same, so the previous attempt's
 * `IMPL_COMPLETED` is still this task's newest reply, and with the HEAD
 * unchanged it would pass for the new attempt's. The send time is
 * `--signal-since`, else the start of this call (which comes after the send;
 * a signal written in between is then not counted, and the call ends
 * unconfirmed rather than early).
 *
 * A verification started again without a new re-instruction (`--reverify`:
 * after a mutex wait's exit 99, or a call that fell over) has no new send to
 * date from: the worker is done and no new signal will come. It keeps the
 * boundary of the call before it (`inherited`, read from the run record by
 * {@link inheritedSignalSince}), or the task's creation when that call had
 * none. `--signal-since` still wins.
 *
 * @param {{ baseline: { createdAt: number, found: boolean }, afterReinstruct?: boolean, reverify?: boolean, signalSince?: string, inherited?: number | null, startedMs: number }} args
 * @returns {number | null}
 */
export function completionSignalSince({ baseline, afterReinstruct, reverify = false, signalSince, inherited = null, startedMs }) {
  const task = baseline.found ? baseline.createdAt : null;
  if (!afterReinstruct) return task;
  const given = signalSince === undefined ? NaN : Date.parse(signalSince);
  const sent = Number.isFinite(given) ? given : reverify ? inherited : startedMs;
  if (sent === null) return task;
  return task === null ? sent : Math.max(task, sent);
}

/** The note a call after a re-instruction leaves its boundary in (`signal-since=<iso>`), for a `--reverify` after it. */
const SIGNAL_SINCE_NOTE = /(?:^|\s)signal-since=(\S+)/;

/**
 * The boundary of the last verification recorded for this task and work item
 * (`signal-since=` in its note), in epoch ms; null when that call had none
 * (it was dated by the task's creation) or nothing is recorded.
 */
export function inheritedSignalSince(records, { issue, item, taskId }) {
  const last = records.filter((r) => r.stage === 'verify' && r.issue === issue && r.taskId === taskId && inItem(r, item ?? null)).at(-1);
  const match = SIGNAL_SINCE_NOTE.exec(String(last?.note ?? ''));
  const at = match ? Date.parse(match[1]) : NaN;
  return Number.isFinite(at) ? at : null;
}

/**
 * The boundary of a call after a re-instruction, written beside the run's logs before
 * it waits (#4244): the record that carries `signal-since=` is written only at
 * the call's end, which a wait that is interrupted never reaches.
 */
export function writeSinceMark(file, taskId, floor) {
  if (floor === null || floor === undefined || !taskId) return;
  try {
    fs.writeFileSync(file, `${JSON.stringify({ taskId, since: new Date(floor).toISOString() })}\n`);
  } catch {
    // Best effort: without the mark a --reverify falls back to the record.
  }
}

function removeSinceMark(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Nothing to remove.
  }
}

/** The mark's boundary (epoch ms) when it is for `taskId`, else null. */
export function readSinceMark(file, taskId) {
  try {
    const mark = JSON.parse(fs.readFileSync(file, 'utf8'));
    const at = Date.parse(mark.since);
    return mark.taskId === taskId && Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

/** The boundary a `--reverify` keeps: the later of the last record's and the mark written before a wait (#4244). */
export function inheritedBoundary(records, key, sinceFile) {
  const fromRecord = inheritedSignalSince(records, key);
  const fromMark = readSinceMark(sinceFile, key.taskId);
  if (fromMark === null) return fromRecord;
  return fromRecord === null ? fromMark : Math.max(fromRecord, fromMark);
}

/**
 * Run `verify` into `logFile` ({@link runVerifyOnce}), and when its run
 * reached no verdict only because a gate's mutex stayed held for its whole
 * budget ({@link mutexWaitOnly}), start it again, up to `o.mutexRetries`
 * times (#3938) — the requeue a person did by hand with `--after-reinstruct`.
 * Before each new start the checks of a start are made again: a newer task
 * ends it (superseded), a HEAD that moved since the first start stops it (the
 * worker is still committing; the exit 99 stands), and the manifest is taken
 * again (onVerifyStart). Each try keeps its own log ({@link tryLogFile}); the
 * runs sent back are returned as `earlier`, so the record's split is the sum
 * of all tries, and the note names them (`mutex-requeue=<n>`).
 *
 * A try that was not started — the wait before it was not answered free (#4934 S1b) — is `held` (its cause and
 * which start of the call it would have been): the tries before it are all `earlier`, and none gives the verdict.
 *
 * `ctx.taskId` takes the same value as the `--task` in `args`, so use startVerify, which does: without it no
 * contract is checked and the note wrongly says no task is known (#4891).
 *
 * @returns {{ exitCode: number, log: string, notes: string[], superseded: string | null, earlier: object[], held?: { cause: object, attempt: number, head: string } }}
 */
export function runVerify(ctx, args, logFile) {
  const { run, o, cwd, supersededBy } = ctx;
  const retries = Number(o.mutexRetries ?? DEFAULT_MUTEX_RETRIES);
  const head = git(run, o.worktree, ['rev-parse', 'HEAD']).trim();
  const notes = [];
  const tries = [];
  /** The result of `one`, the last try; `sentBack`: `one`'s run is itself one of `tries` (no new start followed). */
  const finish = (one, sentBack, extra = []) => {
    if (tries.length === 0) return { ...one, notes, earlier: [] };
    const earlier = (sentBack ? tries.slice(0, -1) : tries).map((t) => t.view);
    const last = sentBack ? tries.at(-1).view : readRun(run, o.cli, o.wt, runIdOf(one.log), cwd);
    const runs = [...tries.map((t) => t.runId), ...(sentBack ? [] : [runIdOf(one.log) ?? '?'])];
    const total = verifyTiming(last, earlier).mutexSec;
    notes.push(
      `mutex-requeue=${runs.length - 1}`,
      `mutex-runs=${runs.join(',')}`,
      ...(total === undefined ? [] : [`mutexSec-total=${total}`]),
      ...extra
    );
    return { ...one, notes, earlier };
  };
  for (let attempt = 1; ; attempt++) {
    const one = runVerifyOnce(ctx, args, tryLogFile(logFile, attempt));
    notes.push(...one.notes);
    if (one.held) {
      if (tries.length > 0) notes.push(`mutex-requeue=${tries.length - 1}`, `mutex-runs=${tries.map((t) => t.runId).join(',')}`);
      return { ...one, notes, earlier: tries.map((t) => t.view), held: { ...one.held, head } };
    }
    if (one.superseded || one.exitCode !== NO_VERDICT_EXIT) return finish(one, false);
    const runId = runIdOf(one.log);
    const view = readRun(run, o.cli, o.wt, runId, cwd);
    if (!mutexWaitOnly(view)) return finish(one, false);
    tries.push({ runId, view });
    if (attempt > retries) return finish(one, true, ['mutex-requeue-limit']);
    const newer = supersededBy?.();
    if (newer) return finish({ ...one, superseded: newer }, true);
    if (git(run, o.worktree, ['rev-parse', 'HEAD']).trim() !== head) return finish(one, true, ['mutex-requeue-stopped=head-moved']);
  }
}

/**
 * The one way this script starts a verification (#4891): `verify --task`, the
 * contract check before each start and its messages all take this `taskId`.
 * Null is "no task is known": no `--task` (the server picks) and no check.
 */
function startVerify(ctx, taskId, logFile) {
  const { o } = ctx;
  const taskArgs = taskId !== null ? ['--task', taskId] : [];
  return runVerify({ ...ctx, taskId }, ['verify', o.wt, ...taskArgs, '--instance', o.instance], logFile);
}

/**
 * Run `verify` into `logFile`, and when another run of the worktree is still
 * going (`already in progress`: a re-instruction's old run, or one a person
 * started), wait for that run to end and start again (#3883 P4) — rather than
 * taking the 409's exit 99 as the result. The verdict is the run this call
 * started (its `Verifying: … (run <id>)` line), never the run waited for.
 *
 * `starts` counts the starts of the whole call, for the attempt a hold names.
 *
 * @returns {{ exitCode: number, log: string, notes: string[], superseded: string | null, held?: { cause: object, attempt: number } }}
 */
function runVerifyOnce({ spawnToLog, run, sleep, now, o, cwd, supersededBy, onVerifyStart, waitHeavy, budget, starts = { count: 0 }, error, taskId = null }, args, logFile) {
  const notes = [];
  for (let attempt = 1; ; attempt++) {
    // No other heavy run on the machine before this one starts (#4631; given only by the entry, with the
    // budget of the call: #4934 S1b). Not answered free: nothing is prepared and nothing is started.
    const waited = budget ? askWait(budget, waitHeavy) : waitWithoutBudget(waitHeavy);
    starts.count += 1;
    if (waited.state !== 'free') {
      return { exitCode: UNCONFIRMED_EXIT, log: '', notes, superseded: null, held: { cause: waitHold('outer', waited), attempt: starts.count } };
    }
    let checkedTask = null;
    if (taskId !== null) {
      checkedTask = readTaskForCheck(run, o.cli, taskId, cwd, sleep);
      if (!checkedTask) {
        error?.(
          `wait-verify: task ${taskId}: task show --json を再照会しても契約を読めない（失敗・JSON 不正・id 不一致）。task を作り直して verify`
        );
        return { exitCode: 2, log: '', notes, superseded: null, stopped: true };
      }
    } else {
      error?.(
        'wait-verify: note: task を決められない（--task が無く、始めの一覧にも無い）— 契約のファイルを照らさずに verify する'
      );
    }
    // The environment this verification starts in (#3883 H-8), before the contract check.
    onVerifyStart?.();
    if (taskId !== null) {
      const stopped = taskContractProblem({
        task: checkedTask,
        worktree: o.worktree,
        error,
        taskId,
      });
      if (stopped !== null) return { exitCode: stopped, log: '', notes, superseded: null, stopped: true };
    }
    const exitCode = spawnToLog(o.cli, args, { cwd, logFile });
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    const busy = VERDICT_EXIT_CODES.includes(exitCode) ? null : busyRunOf(log);
    if (!busy) return { exitCode, log, notes, superseded: null };
    const other = awaitRunEnd({ run, sleep, now, o, cwd, supersededBy }, busy.runId);
    // Why the wait gave up, on stderr only: the record's note keeps its shape (#4463 I4).
    if (other.gaveUp) error?.(`wait-verify: run ${busy.runId}: busy-gave-up=${other.gaveUp}`);
    notes.push(`waited-for=run ${busy.runId ?? '?'}${other.ended ? '' : '(still running)'}`);
    if (other.superseded) return { exitCode, log, notes, superseded: other.superseded };
    if (!other.ended || attempt >= VERIFY_BUSY_ATTEMPTS) return { exitCode, log, notes, superseded: null };
  }
}

/**
 * Wait for the verification run `runId` to leave `running` (or, unnamed, one poll interval).
 * `gaveUp` names why a wait ended without the run ending: `unreachable@<s>` or `cap@<s>`, in
 * seconds awake (#4463).
 */
function awaitRunEnd({ run, sleep, now, o, cwd, supersededBy }, runId) {
  if (!runId) {
    sleep(SIGNAL_POLL_SEC * 1000);
    return { ended: true, superseded: supersededBy?.() ?? null };
  }
  const capSec = VERIFY_BUSY_CAP_SEC;
  let awakeSec = 0;
  let unreachableSec = 0;
  let last = now().getTime();
  for (;;) {
    const view = readRun(run, o.cli, o.wt, runId, cwd);
    const at = now().getTime();
    // Awake time (#4463 P1-1): a gap longer than a poll (sleep, a clock jump) counts as one step.
    const step = Math.min(Math.max(0, (at - last) / 1000), VERIFY_AWAKE_STEP_MAX_SEC);
    last = at;
    awakeSec += step;
    if (view && view.status !== 'running') return { ended: true, superseded: supersededBy?.() ?? null };
    // Read as running: alive. Not read: counts towards the unreachable window, which a read resets.
    unreachableSec = view ? 0 : unreachableSec + step;
    const newer = supersededBy?.();
    if (newer) return { ended: false, superseded: newer };
    if (unreachableSec >= VERIFY_UNREACHABLE_SEC) {
      return { ended: false, superseded: null, gaveUp: `unreachable@${Math.round(unreachableSec)}` };
    }
    if (awakeSec >= capSec) return { ended: false, superseded: null, gaveUp: `cap@${Math.round(awakeSec)}` };
    sleep(SIGNAL_POLL_SEC * 1000);
  }
}

/**
 * Tie a verdict to the finished work (3-3).
 *
 * `ctx.signal` is the completion signal main() already waited for before the
 * verification (#3883); without it the signal, when one is needed, is waited
 * for here, as before. The verification's start is read by the run id its log
 * printed (H-5): `verdict.runId` when main() took it from the verification's
 * own log (runIdOf), else runIdOf of the folded log.
 *
 * A re-verification's runs that a mutex wait sent back (runVerify, #3938) are
 * returned as `earlier`, for the record's split.
 *
 * A re-verification that was not started is `held`: the verdict before it is not used (#4934 S1b).
 *
 * @returns {{ state: 'confirmed' | 'working' | 'dirty' | 'stopped' | 'held', exitCode: number, log: string, reason: string, reverified: boolean, earlier?: object[] }}
 */
export function confirmCompletion(ctx) {
  const { run, now, o, cwd, verdict } = ctx;
  let { exitCode, log } = verdict;
  const notes = [];

  // 1. The completion signal, for instances whose turn end can come mid-work.
  let signal = ctx.signal ?? null;
  if (!signal && needsCompletionSignal(o)) {
    const seen = awaitCompletionSignal({ ...ctx, since: ctx.since ?? null });
    if (!seen.seen) return { state: 'working', exitCode, log, reason: seen.reason, reverified: false };
    signal = seen;
  }
  if (signal) notes.push(signal.note);

  // 2. Did the verification see the final state? It did not if a commit landed
  //    after it started, if the HEAD moved after the completion signal, or if
  //    it started before the last turn end and the tree has changed since
  //    (3-3 "before-signal").
  // The run main() took from the verification's own log; the folded log may also hold the wait's.
  let runId = verdict.runId !== undefined ? verdict.runId : runIdOf(log);
  const started = runStart(run, o.cli, o.wt, runId, cwd);
  const state = readJson(run, o.cli, ['capture', o.wt, '--instance', o.instance, '--json'], cwd);
  const lastStop = typeof state?.lastStopEventAt === 'number' ? state.lastStopEventAt : null;
  const committedAt = Date.parse(git(run, o.worktree, ['log', '-1', '--format=%cI']).trim());
  const dirty = dirtyPaths(run, o.worktree);
  const beforeSignal = started !== null && lastStop !== null && started < lastStop;
  const committedAfter = started !== null && Number.isFinite(committedAt) && committedAt > started;
  const movedSinceSignal = signal !== null && git(run, o.worktree, ['rev-parse', 'HEAD']).trim() !== signal.head;
  if (runId) notes.push(`run=${runId}`);
  if (started === null) notes.push('run-start=unknown');
  if (lastStop === null) notes.push('last-stop=unknown');

  let reverified = false;
  let earlier = [];
  if (committedAfter || movedSinceSignal || (beforeSignal && dirty.length > 0)) {
    if (o.taskId === undefined) {
      return {
        state: 'working',
        exitCode,
        log,
        reason: 'the verification saw an earlier state and there is no --task to re-verify',
        reverified,
      };
    }
    const newer = ctx.supersededBy?.();
    if (newer) return { state: 'working', exitCode, log, reason: newer, reverified };
    const reLog = `${o.logFile.replace(/\.log$/, '')}.reverify.log`;
    const reStart = now().getTime();
    const again = startVerify(ctx, o.taskId, reLog);
    if (again.stopped) {
      return { state: 'stopped', exitCode: again.exitCode, log, reason: '', reverified: true, earlier: again.earlier ?? [] };
    }
    if (again.held) return { state: 'held', exitCode: again.exitCode, log: '', reason: '', reverified: true, earlier: again.earlier, held: again.held, notes: again.notes };
    ({ exitCode, log } = again);
    reverified = true;
    earlier = again.earlier;
    notes.push('reverified=verify --task', ...again.notes);
    if (again.superseded) return { state: 'working', exitCode, log, reason: again.superseded, reverified, earlier };
    runId = runIdOf(log);
    if (runId) notes.push(`run=${runId}`);
    const recommitted = Date.parse(git(run, o.worktree, ['log', '-1', '--format=%cI']).trim());
    if (Number.isFinite(recommitted) && recommitted > reStart) {
      return { state: 'working', exitCode, log, reason: 'a commit landed during the re-verification', reverified, earlier };
    }
  } else if (beforeSignal) {
    notes.push('timing=before-signal(no change since)');
  }

  const after = dirtyPaths(run, o.worktree);
  if (after.length > 0) {
    return { state: 'dirty', exitCode, log, reason: `uncommitted changes: ${after.slice(0, 5).join(', ')}`, reverified, earlier };
  }
  return { state: 'confirmed', exitCode, log, reason: notes.join(' '), reverified, earlier };
}

const USAGE = `Usage:
  node scripts/orchestrate/wait-verify.mjs --run-dir <dir> --issues <range> --issue <N> --wt <worktree-id> --worktree <path> --instance <agent>
       [--task <id>] [--model <opus|sonnet|->] [--timeout <sec>] [--log <file>] [--after-reinstruct] [--require-signal] [--signal-timeout <sec>] [--cli <commandmatedev>]
       [--item <work item>] [--mutex-retries <n>] [--signal-since <iso8601>] [--reverify]
  node scripts/orchestrate/wait-verify.mjs --auto-yes-off --wt <worktree-id> --instance <agent> [--cli <commandmatedev>]`;

export const FLAGS = {
  '--run-dir': 'runDir',
  '--issues': 'issues',
  '--issue': 'issue',
  '--wt': 'wt',
  '--worktree': 'worktree',
  '--instance': 'instance',
  '--task': 'taskId',
  '--model': 'model',
  '--timeout': 'timeout',
  '--signal-timeout': 'signalTimeout',
  '--log': 'log',
  '--cli': 'cli',
  '--item': 'item',
  '--mutex-retries': 'mutexRetries',
  '--signal-since': 'signalSince',
};
const EMPTY_REFUSED_FLAGS = new Set([
  '--run-dir',
  '--issues',
  '--issue',
  '--wt',
  '--worktree',
  '--instance',
  '--task',
  '--cli',
  '--timeout',
  '--signal-timeout',
  '--mutex-retries',
  '--signal-since',
]);
const SWITCHES = {
  '--after-reinstruct': 'afterReinstruct',
  '--reverify': 'reverify',
  '--require-signal': 'requireSignal',
  '--auto-yes-off': 'autoYesOff',
};

export function parseArgs(argv) {
  const options = {
    afterReinstruct: false,
    reverify: false,
    requireSignal: false,
    autoYesOff: false,
    timeout: String(DEFAULT_TIMEOUT_SEC),
    signalTimeout: String(DEFAULT_SIGNAL_TIMEOUT_SEC),
    mutexRetries: String(DEFAULT_MUTEX_RETRIES),
    cli: 'commandmatedev',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (SWITCHES[arg]) options[SWITCHES[arg]] = true;
    else if (FLAGS[arg] && i + 1 < argv.length) {
      const value = argv[++i];
      if (EMPTY_REFUSED_FLAGS.has(arg) && value.trim() === '') {
        return { error: `${arg} requires a non-empty value` };
      }
      options[FLAGS[arg]] = value;
    } else return { error: `unknown or incomplete argument: ${arg}` };
  }
  const required = options.autoYesOff
    ? ['--wt', '--instance']
    : ['--run-dir', '--issues', '--issue', '--wt', '--worktree', '--instance'];
  for (const flag of required) {
    if (!options[FLAGS[flag]]) return { error: `${flag} is required` };
  }
  for (const flag of ['--timeout', '--signal-timeout']) {
    if (!/^\d+$/.test(options[FLAGS[flag]])) return { error: `${flag} must be seconds (got ${options[FLAGS[flag]]})` };
  }
  if (!/^\d+$/.test(options.mutexRetries)) return { error: `--mutex-retries must be a count (got ${options.mutexRetries})` };
  // 3-4: after a re-instruction the task has ended, so `wait --verify` would judge
  // an unattached run (scope SKIP, env-clean ERROR). The task must be named.
  // A verification started again (no new re-instruction) is judged as after one: wait → verify --task.
  if (options.reverify) options.afterReinstruct = true;
  if (options.afterReinstruct && !options.taskId) return { error: `${options.reverify ? '--reverify' : '--after-reinstruct'} needs --task <id>` };
  if (options.signalSince !== undefined) {
    if (!options.afterReinstruct) return { error: '--signal-since is for --after-reinstruct (the re-instruction\'s send time)' };
    if (!Number.isFinite(Date.parse(options.signalSince))) return { error: `--signal-since must be an ISO 8601 date-time (got ${options.signalSince})` };
  }
  const badItem = itemProblem(options.item);
  if (badItem) return { error: badItem };
  return { options };
}

/**
 * @param {string[]} argv
 * @param {{
 *   spawnToLog?: typeof defaultSpawnToLog,
 *   resolveTarget?: typeof defaultResolveTarget,
 *   run?: typeof defaultRun,
 *   sleep?: (ms: number) => void,
 *   now?: () => Date,
 *   home?: string,
 *   log?: (line: string) => void,
 *   error?: (line: string) => void,
 *   waitHeavy?: (budget?: object) => { state?: string } | void,   before each `verify` starts (#4631); only the entry gives the real one
 *   resourceBudgetMs?: number,   the budget of those waits, one for the call (#4934 S1b); only the entry gives it
 *   confirmCompletion?: typeof confirmCompletion,   a test's answer in place of the real one (#4974)
 * }} [deps]
 * @returns {number} exit code
 */
export function main(argv, deps = {}) {
  const { spawnToLog = defaultSpawnToLog, run = defaultRun, sleep = defaultSleep, now = () => new Date() } = deps;
  const resolveTarget = deps.resolveTarget ?? defaultResolveTarget;
  const log = deps.log ?? ((line) => console.log(line));
  const error = deps.error ?? ((line) => console.error(line));

  const parsed = parseArgs(argv);
  if (parsed.error) {
    error(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  const noBudget = budgetProblem(deps);
  if (noBudget) { error(noBudget); return 1; }
  const o = parsed.options;
  const cwd = process.cwd();

  // One id for everything that follows — the wait, the verifications, the task
  // comparison, capture and Auto-Yes: tasks carry the resolved id, not the alias.
  // Unresolvable means nothing is sent and nothing is waited for (#3587 review 2-3).
  const target = resolveTarget(o.wt, o.instance, { cwd, cli: o.cli, run, withTool: true });
  if ('error' in target) {
    error(`cannot resolve --instance '${o.instance}' in ${o.wt}: ${target.error}`);
    return 2;
  }
  o.instance = target.instanceId;
  o.cliToolId = target.cliToolId ?? null;

  try {
    if (o.autoYesOff) {
      const autoYes = disableAutoYes({ run, sleep, cli: o.cli, wt: o.wt, instance: o.instance, cwd, error });
      log(`auto-yes ${o.wt} (${o.instance}): ${autoYes}`);
      return autoYes === 'off' ? 0 : 1;
    }

    const issue = Number(o.issue);
    // A log of this attempt's own (#3883): the work item's next free name, or `--log` if it is new.
    let claimed;
    try {
      claimed = o.log ? claimLog(o.log) : allocateLog(o.runDir, 'wait', workItemName(issue, o.item));
    } catch (err) {
      if (!err?.usage) throw err;
      error(`${err.message}\n${USAGE}`);
      return 2;
    }
    o.logFile = claimed.file;
    const started = now();
    // The inputs of this execution (#3883 H-8): at the start, before each verification, after the verdict.
    const home = deps.home ?? os.homedir();
    const manifest = () => takeManifest({ worktree: o.worktree, home });
    const env = { start: manifest(), verify: null, end: null, file: `${o.logFile.replace(/\.log$/, '')}.env.json`, closed: null };
    const instance = o.instance;
    /**
     * The baseline from a readable list. `--task` beyond the TASK_LIST_LIMIT
     * newest is read on its own, so the comparison goes on (by creation time)
     * rather than stopping (#3633 B). A `--task` the server does not show
     * either is not in the ledger: unwatched, as before.
     */
    const takeBaseline = (tasks) => {
      const listed = baselineTask(tasks, instance, o.taskId, started.getTime());
      if (listed.found || o.taskId === undefined) return listed;
      const own = readTask(run, o.cli, o.taskId, cwd);
      const createdAt = own ? Date.parse(own.createdAt) : NaN;
      return Number.isFinite(createdAt) ? { id: o.taskId, createdAt, found: true } : listed;
    };
    let startTasks = readTasks(run, o.cli, o.wt, cwd);
    for (let attempt = 1; startTasks === null && attempt < START_TASK_ATTEMPTS; attempt++) {
      sleep(START_TASK_RETRY_MS);
      startTasks = readTasks(run, o.cli, o.wt, cwd);
    }
    let baseline = startTasks === null
      ? baselineTask(null, instance, o.taskId, started.getTime())
      : takeBaseline(startTasks);
    // An unreadable list at the start is not "no task": the baseline is taken
    // when the list reads again, and the call is watched meanwhile (#3587 review 2-2).
    let baselinePending = startTasks === null;
    // Watched when the ledger shows the task, or may yet show it. A readable
    // list without it leaves nothing to compare against.
    const watching = baseline.found || baselinePending;
    /** The reason a newer task makes a verdict on `baseline` meaningless, or null (#3587). */
    const supersededBy = () => {
      if (!watching) return null;
      const tasks = readTasks(run, o.cli, o.wt, cwd);
      if (tasks === null) return null;
      if (baselinePending) {
        baselinePending = false;
        baseline = takeBaseline(tasks);
      }
      if (!baseline.found) return null;
      const newer = newerTask(tasks, instance, baseline);
      return newer ? supersededReason(newer, baseline) : null;
    };
    let superseded = null;
    const watch = () => {
      superseded = supersededBy();
      return superseded !== null;
    };
    /** This attempt's execution key (execution-key.mjs): the task is the one the call is tied to. */
    const key = () =>
      executionKey({
        issues: o.issues,
        issue,
        item: o.item,
        taskId: o.taskId ?? (baseline.found ? baseline.id : null),
        attempt: claimed.attempt,
      });
    // The wait does not verify: `wait --verify` starts the verification inside
    // the CLI, where no check can come between the turn end and the run (#3587)
    // and no manifest can be taken before it starts (#3883 N8). This script
    // starts `verify` itself, after one more check and with the manifest taken
    // first (runVerify's onVerifyStart). An instance whose turn end can come
    // mid-work starts it only after its completion signal (#3883 P4).
    const needsSignal = needsCompletionSignal(o);
    /** From when a completion signal counts (completionSignalSince): read when it is needed, after the baseline settled. */
    // Keyed by the work item, not by the log: each call claims a log of its own.
    const sinceFile = path.join(o.runDir, `wait-${workItemName(issue, o.item)}.since.json`);
    const inherited = o.reverify ? inheritedBoundary(readRecords(o.runDir, o.issues).records, { issue, item: o.item, taskId: o.taskId }, sinceFile) : null;
    const signalFloor = () =>
      completionSignalSince({
        baseline, afterReinstruct: o.afterReinstruct, reverify: o.reverify, signalSince: o.signalSince, inherited, startedMs: started.getTime(),
      });
    // The boundary is kept before the wait (#4244): a wait that ends before it
    // is recorded still leaves it for a `--reverify`. A new send (no
    // `--after-reinstruct`) starts the task's attempt again: the old one goes.
    if (o.afterReinstruct && !o.reverify) writeSinceMark(sinceFile, o.taskId, signalFloor());
    else if (!o.afterReinstruct) removeSinceMark(sinceFile);
    const waitArgs = ['wait', o.wt, '--instance', instance, '--on-prompt', 'human', '--timeout', o.timeout];
    let exitCode = spawnToLog(o.cli, waitArgs, { cwd, logFile: o.logFile, ...(watching ? { watch } : {}) });
    let verdictLog = fs.existsSync(o.logFile) ? fs.readFileSync(o.logFile, 'utf8') : '';
    /** The run the verification started (runIdOf): its gates are the record's timing (#3909). */
    let verifyRunId = null;
    /** The runs before it that a mutex wait sent back (#3938): their waits count in the record's split. */
    let verifyEarlier = [];
    const verifyCtx = {
      spawnToLog, run, sleep, now, o, cwd, supersededBy, error, waitHeavy: deps.waitHeavy, budget: budgetOf(deps), starts: { count: 0 },
      onVerifyStart: () => {
        env.verify = manifest();
      },
    };
    /** Notes about the verification (a run waited for) that go into the record. */
    const verifyNotes = [];
    let signal = null;
    let signalMissing = null;
    /** The verification that was not started: the wait before it ran out or could not be read (#4934 S1b). */
    let held = null;

    const verifiable = exitCode === 0 || (!o.afterReinstruct && exitCode === NOT_STARTED_EXIT);
    if (verifiable && !superseded) {
      superseded = supersededBy();
      if (!superseded && needsSignal) {
        const seen = awaitCompletionSignal({ ...verifyCtx, since: signalFloor() });
        if (seen.seen) signal = seen;
        else if (seen.reason.startsWith('a newer task ')) superseded = seen.reason;
        else signalMissing = seen.reason;
      }
      if (!superseded && !signalMissing) {
        // 3-4: `wait` → `verify --task`. The gates are the contract's plus the builtins.
        // The instance is passed as `wait --verify` passes it: OpenCode's work
        // evidence is read per instance, so leaving it out changes the verdict.
        // No task known (the list never read, or it shows none of this instance) leaves the task to the server, as `wait --verify` does.
        // The number is decided here once for the first start and its restarts (#4891).
        const verifyTask = o.taskId ?? (baseline.found ? baseline.id : null);
        const verifyLog = `${o.logFile.replace(/\.log$/, '')}.verify.log`;
        const verified = startVerify(verifyCtx, verifyTask, verifyLog);
        if (verified.stopped) return verified.exitCode;
        verifyNotes.push(...verified.notes);
        superseded = verified.superseded;
        held = verified.held ?? null;
        verdictLog = o.afterReinstruct ? '' : verdictLog;
        verdictLog += verified.log;
        verifyRunId = runIdOf(verified.log);
        verifyEarlier = verified.earlier;
        // As `wait --verify` folds it: a green run does not turn "never started" into a pass.
        exitCode = exitCode === NOT_STARTED_EXIT && verified.exitCode === 0 ? NOT_STARTED_EXIT : verified.exitCode;
      }
    }
    // A newer task that came while the verification ran: its verdict is not the old task's.
    if (!superseded && !signalMissing && !held && VERDICT_EXIT_CODES.includes(exitCode)) superseded = supersededBy();
    /**
     * The end manifest, taken once and kept next to the log under this call's
     * key. `duringVerify`: inputs that changed after the last verification
     * started; `duringTask`: since the call started (#3883 H-8).
     */
    const closeEnv = () => {
      if (env.closed) return env.closed;
      env.end = manifest();
      const duringTask = diffManifest(env.start, env.end);
      const duringVerify = env.verify ? diffManifest(env.verify, env.end) : [];
      env.closed = { hash: manifestHash(env.end), duringTask, duringVerify };
      fs.writeFileSync(
        env.file,
        `${JSON.stringify({ key: key(), start: env.start, verify: env.verify, end: env.end, changed: { duringTask, duringVerify } }, null, 2)}\n`
      );
      return env.closed;
    };
    const envNotes = () => {
      const closed = closeEnv();
      return [`env=${closed.hash}`, ...(closed.duringTask.length > 0 ? [`env-changed=${closed.duringTask.join(',')}`] : [])];
    };
    /** The boundary after a re-instruction, kept in the record for a `--reverify` after this call. */
    const sinceNote = () => {
      const floor = o.afterReinstruct ? signalFloor() : null;
      return floor === null ? [] : [`signal-since=${new Date(floor).toISOString()}`];
    };
    const extraNotes = () => [...verifyNotes, ...sinceNote(), `key=${key()}`, ...envNotes()].join(' ');

    const record = (result, head, noteOf) => {
      const durationSec = Math.round((now().getTime() - started.getTime()) / 1000);
      // The note and the timing take their gates from one read of the stored run (#3928).
      const view = readRun(run, o.cli, o.wt, verifyRunId, cwd);
      const items = envCleanItems(verdictLog, view);
      const verdictNote = typeof noteOf === 'function' ? noteOf(view) : noteOf;
      const note = items.length > 0 ? `${verdictNote} ${envCleanItemsNote(items)}` : verdictNote;
      const { file } = appendRecord(
        o.runDir,
        o.issues,
        {
          issue,
          stage: 'verify',
          result,
          head,
          taskId: o.taskId,
          agent: o.instance,
          model: o.model,
          durationSec,
          // The waits and the execution apart (#3909); absent when no gate recorded a split.
          ...verifyTiming(view, verifyEarlier),
          note,
          item: o.item,
          key: key(),
        },
        now()
      );
      log(`verify #${workItemName(issue, o.item)} ${head.slice(0, 7)} ${result}: ${note}`);
      log(`recorded -> ${file} (log: ${o.logFile})`);
      // The same item in another worker's verification (#4148): said here, and by `run-log.mjs status`.
      if (items.length > 0) {
        for (const shared of envCleanShared(readRecords(o.runDir, o.issues).records)) {
          if (items.includes(shared.item)) log(formatEnvCleanShared(shared));
        }
      }
    };
    const headNow = () => git(run, o.worktree, ['rev-parse', 'HEAD']).trim();

    /**
     * The one line of a verification that was not started (#4934 S1b), at the HEAD it was meant for. The
     * verdict of a run before it is not used, and Auto-Yes stays. A record that cannot be written is said on
     * stderr; the call is a hold all the same.
     */
    const recordHeld = ({ cause, attempt, head }) => {
      verdictLog = '';
      verifyRunId = null;
      const task = o.taskId ?? (baseline.found ? baseline.id : 'unknown');
      const text = `heavy-wait outer ${cause.reason} (attempt ${attempt} not started);${waitedFields(cause)} task=${task}`;
      const next = task === 'unknown' ? 'find the task by hand (never the newest one unasked), then verify again with --reverify --task <id>' : `verify again with --reverify --task ${task}`;
      try {
        record('fail', head, `unconfirmed: ${text} ${extraNotes()} auto-yes=kept`);
      } catch (err) {
        error(`wait-verify: the hold could not be recorded: ${err instanceof Error ? err.message : String(err)}`);
      }
      error(`wait-verify #${workItemName(issue, o.item)}: on hold, unconfirmed: ${text} — ${holdHint(cause, 'wait-verify', next)}`);
      return UNCONFIRMED_EXIT;
    };
    if (held) return recordHeld(held);

    if (superseded) {
      // The worker is working on the newer task: Auto-Yes stays, and no verdict is taken on the old one.
      record('fail', headNow(), (view) => `unconfirmed: ${superseded}; ${summarizeVerdict(verdictLog, exitCode, view).line} ${extraNotes()} auto-yes=kept`);
      return UNCONFIRMED_EXIT;
    }

    if (signalMissing) {
      // No signal: the turn end was mid-work, so nothing was verified and Auto-Yes stays.
      record('fail', headNow(), (view) => `unconfirmed: ${signalMissing}; ${summarizeVerdict(verdictLog, exitCode, view).line} ${extraNotes()} auto-yes=kept`);
      return UNCONFIRMED_EXIT;
    }

    if (!VERDICT_EXIT_CODES.includes(exitCode)) {
      // No verdict (prompt, timeout, error): the worker may still be working, so Auto-Yes stays.
      record('fail', headNow(), (view) => `${summarizeVerdict(verdictLog, exitCode, view).line} ${extraNotes()} auto-yes=kept`);
      return exitCode;
    }

    const confirmed = (deps.confirmCompletion ?? confirmCompletion)({
      ...verifyCtx, verdict: { exitCode, log: verdictLog, ...(verifyRunId ? { runId: verifyRunId } : {}) }, signal, since: signalFloor(),
    });
    if (confirmed.state === 'stopped') return confirmed.exitCode;
    if (confirmed.state === 'held') {
      verifyNotes.push(...confirmed.notes);
      verifyEarlier = confirmed.earlier;
      return recordHeld(confirmed.held);
    }
    verdictLog = confirmed.log;
    const verdictLine = (view) => summarizeVerdict(confirmed.log, confirmed.exitCode, view).line;
    // A re-verification (3-3) is the run the verdict is now taken on.
    if (confirmed.reverified) {
      verifyRunId = runIdOf(confirmed.log);
      verifyEarlier = confirmed.earlier ?? [];
    }
    // Only these two go on to a verdict (#4974): `working`, or a state this script does not know, is unconfirmed.
    if (confirmed.state !== 'confirmed' && confirmed.state !== 'dirty') {
      const why = confirmed.state === 'working' ? confirmed.reason : `the completion check answered an unknown state (${String(confirmed.state)})`;
      record('fail', headNow(), (view) => `unconfirmed: ${why}; ${verdictLine(view)} ${extraNotes()} auto-yes=kept`);
      return UNCONFIRMED_EXIT;
    }
    // Last check before the verdict is taken and Auto-Yes goes off (a re-verification or the signal wait may have run).
    const late = supersededBy();
    if (late) {
      record('fail', headNow(), (view) => `unconfirmed: ${late}; ${verdictLine(view)} ${extraNotes()} auto-yes=kept`);
      return UNCONFIRMED_EXIT;
    }
    // The inputs changed while the last verification ran: the verdict belongs to neither environment (#3883 H-8).
    const movedEnv = closeEnv().duringVerify;
    if (movedEnv.length > 0) {
      record(
        'fail',
        headNow(),
        (view) => `unconfirmed: the inputs changed during the verification (${movedEnv.join(',')}; see ${path.basename(env.file)}); ${verdictLine(view)} ${extraNotes()} auto-yes=kept`
      );
      return UNCONFIRMED_EXIT;
    }

    // A re-verification that reached no verdict (99 after the mutex requeues, …) is
    // treated as the normal path treats one: the worker may still be working, so Auto-Yes stays (#3938 review 1).
    if (!VERDICT_EXIT_CODES.includes(confirmed.exitCode)) {
      const line = (view) =>
        confirmed.state === 'dirty'
          ? `unconfirmed: ${confirmed.reason}; ${verdictLine(view)}`
          : `${verdictLine(view)}${confirmed.reason ? ` ${confirmed.reason}` : ''}`;
      record('fail', headNow(), (view) => `${line(view)} ${extraNotes()} auto-yes=kept`);
      return confirmed.exitCode;
    }

    // The worker's turn is over: nothing is left for Auto-Yes to answer.
    const autoYes = disableAutoYes({ run, sleep, cli: o.cli, wt: o.wt, instance: o.instance, cwd, error });
    // The tree is clean here (or the record is a fail), so this HEAD is what the verification saw.
    const head = headNow();
    if (confirmed.state === 'dirty') {
      record('fail', head, (view) => `unconfirmed: ${confirmed.reason}; ${verdictLine(view)} ${extraNotes()} auto-yes=${autoYes}`);
      return confirmed.exitCode === 0 ? UNCONFIRMED_EXIT : confirmed.exitCode;
    }
    const extra = confirmed.reason ? ` ${confirmed.reason}` : '';
    record(confirmed.exitCode === 0 ? 'ok' : 'fail', head, (view) => `${verdictLine(view)}${extra} ${extraNotes()} auto-yes=${autoYes}`);
    return confirmed.exitCode;
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // First on stderr when this checkout is behind origin/develop (#4574 N-V).
  const stale = staleCheckoutWarning(path.dirname(fileURLToPath(import.meta.url)), { tool: 'wait-verify.mjs' });
  if (stale) console.error(stale);
  process.exit(main(process.argv.slice(2), { ...entryWaits('wait-verify') }));
}
