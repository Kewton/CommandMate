#!/usr/bin/env node
/**
 * `/orchestrate` 3-1 / 3-5 / 3-5b: send a worker its contract, and for Claude
 * pin the contract's model and check the model the session runs on (Issue #3883 P3).
 *
 * Claude's model is fixed when the session starts, from the worktree's
 * `.claude/settings.local.json`. The runbook's `set_claude_model` wrote
 * `"sonnet"` for sonnet and deleted the key for opus, so an opus worker ran on
 * whatever `~/.claude/settings.json` said — the operator's global default,
 * which changes (fable on 2026-10-23, summary-3749-3839). The check after the
 * send then retried a mismatch once and went on with the wrong model.
 *
 * Here the model is always written explicitly (MODEL_SETTINGS), only into a
 * settings file git ignores, and the global settings are neither read nor
 * written. The contract is not what starts the session: a short message that
 * asks for no work (INIT_MESSAGE, no Auto-Yes) starts it, and the model the
 * session reports (`capture --json`'s `model`) must match before the contract
 * and Auto-Yes go out. Unknown or another model restarts the session once
 * (stop, write again, start again); still not matching, the session is stopped
 * and the call fails (40 / 41) with the contract never sent. Every stop is
 * checked — the kill's exit code and the instance no longer running — and a
 * stop that cannot be confirmed fails the call (42) without sending anything
 * more, so a session on the old model is never handed the contract. Auto-Yes
 * is armed per worktree × instance and outlives the session (a grant left on
 * answers whatever the next session shows), so before every start it is
 * turned off and read back off from the state store (`instances --json`'s
 * `autoYes`), whether a session ran or not; unconfirmed, nothing is sent (43).
 *
 * The send's output goes to `send-<issue>[-<item>][.a<n>].out` / `.err` in the
 * run directory (the starting message's to `send-init-…`), taken exclusively
 * (execution-key.mjs), so two sends of one Issue never write to the same
 * files. stdout is the task id only.
 *
 * The starting message is also what fixes the worker's role (Issue #4115): the
 * generation and injection fingerprint `capture --json` reports after it are read
 * again right before the contract. A difference means the process was replaced or
 * another role went in, and the contract is not sent (44). A change of the settings
 * while the process stays the same is the server's to refuse (`POST /tasks`, exit
 * of the `send`), since only the server can resolve them.
 *
 * What was read goes with the contract (Issue #4116), and the server reads it again
 * right before the first key: a process replaced after that last read, even with
 * the same role, gets nothing (`send` exit 32). That too is stopped and is 44.
 * A roster that moved under it is the `send`'s own 31: no contract, and the session
 * left for the next launch to stop. Either way the `send` withdraws the Auto-Yes it
 * armed and no other, so here it is only read back. No role read off a server that does
 * have roles (it restarted, and knows nothing of this process) is not "nothing to
 * pin": stopped and 44, unlike an older server or a tool roles do not apply to.
 *
 * A starting message that was not confirmed (exit 99, #3904) may sit unsent in the
 * composer — drawn late, its Enter lost — and the contract's `send` would refuse
 * `composer-not-empty` (#1880) on every try (Issue #4476). So before the contract the
 * composer is read (`capture --json`'s `composerState`) and NEVER cleared: the contract
 * goes only after two `empty` / `ghost` reads in a row (re-read 5 s apart, 6 times at most).
 * Anything else — text (the starting message's rest or anyone's), a composer that cannot
 * be read (`no_composer`, an unknown state, a failed read) — stops with 1 and no contract,
 * the session left running for a person to look at; the `.err` and the log say what the
 * composer held and the next step (a person clears it and launches again). A process
 * replaced since the model check stops as before (44). A server that reports no
 * `composerState` goes on as before. The starting message is never submitted again: it
 * may have gone.
 *
 * Command Code (Issue #4238, the easy tier) has no Claude model: `--model -` only,
 * and nothing is written to `.claude/`. Its interactive permissions are fixed
 * when the session starts, from the worktree's `.commandcode/settings.local.json`
 * (else `.commandcode/settings.json`) `permissions.defaultMode`, and `ask` stops
 * on a confirmation screen even under Auto-Yes. So before the send that mode is
 * read; `ask`, or a settings file that is not a JSON object, sends nothing (45).
 * Otherwise a running session is stopped (and the stop confirmed, else 42) before
 * the send, as for Claude: one started under `ask` would keep it after the
 * settings were fixed, and the send would reuse it. Command Code is told by the
 * tool the server resolves `--instance` to (`cliToolId`), so an alias of it is
 * checked the same way; the id the server answers is the one every call uses.
 * An `--instance` the server cannot resolve sends nothing (2).
 *
 * OpenCode V2 (Issue #4878) is told by the tool the server resolves
 * (`cliToolId` `opencode-v2`; an alias and `opencode-v2-<n>` too), or — only
 * when the server names no tool — by the id `opencode-v2` or `opencode-v2-<n>`
 * (digits; `opencode` V1 is not V2). Nothing is written to `.claude/` (no
 * `git check-ignore` either). It starts without a model (`--model -`), or with
 * `--model <providerID>/<modelID>#<variant>` passed to the starting message
 * only (a variant-less `--model` is refused by the server, so it is never
 * passed to the CLI nor to the contract's send). The model checked is the
 * modelID (`<providerID>/<modelID>` or before `#`), compared after trimming
 * both ends and exactly — never by substring; `--model -` takes the user's
 * default and logs the model read. While the reported model is empty and
 * `sessionStatus` is `running`, V2 re-reads every READY_POLL_SEC without
 * counting those reads against MODEL_READS, capped at READY_MAX_POLLS ×
 * READY_POLL_SEC per start (using it up is unreadable); non-running nulls and
 * unreadable answers still count to MODEL_READS, MODEL_READ_INTERVAL_SEC apart.
 * The reported model has no providerID or
 * variant, and the log says they were not checked. `opus` / `sonnet` and
 * malformed model values are usage errors (exit 2, nothing sent). Every
 * `capture --json` answer after the starting message (model and ready reads)
 * is checked for `structuredEvents.lastEventDetail` or `closedDetail` being
 * `error`: a `lastEventAt` before the starting message was sent is an earlier
 * conversation's, while a missing or non-numeric timestamp counts. It stops
 * the session and returns 1 (`start FAILED`) without a restart, even when the
 * model was read or ready; a server with no `structuredEvents` proceeds.
 *
 * Exit code (send): 0 sent (and for Claude the model matched before the
 * contract went out); 40 the model did not match after one restart (OpenCode V2:
 * the modelID did not match); 41 the model could not be read after one restart
 * (the session is stopped and the contract not sent in both); 42 a stop could
 * not be confirmed (nothing more sent); 43 Auto-Yes could not be confirmed off
 * before the start, which includes an instance list or roles that could not be
 * read (nothing sent); 44 the role fixed at the starting message no longer
 * holds (stopped, not sent); 45 a Command Code worktree whose permissions
 * default is `ask`, or cannot be read (nothing sent); 2 a usage error (a Claude
 * model for Command Code too, and a model a seat does not take), an
 * `--instance` that cannot be resolved, or a settings file git does not ignore
 * (nothing sent); 1 any other failure (the session did not come back ready
 * after the starting message, or OpenCode V2 read a starting-message error in
 * `structuredEvents`: stopped, contract not sent; or — Issue #4476 — the
 * composer did not read clean twice in a row after a starting message that was
 * not confirmed: nothing cleared, the session NOT stopped, contract not sent);
 * otherwise the `send`'s own exit code (99 = not sent, 3-1's cold start; 31 /
 * 32, see docs/orchestrate/workers.md "3-1 send とワーカーの起動の exit code").
 *
 * Usage:
 *   node scripts/orchestrate/launch-worker.mjs send --run-dir <dir> --issue <N> [--item <work item>]
 *        --wt <worktree-id> --worktree <path> --instance <agent> --contract <file>
 *        [--model <opus|sonnet|->|<providerID>/<modelID>[#<variant>]] [--duration <1h..24h>] [--cli <commandmatedev>]
 *   node scripts/orchestrate/launch-worker.mjs set-model --worktree <path> --model <opus|sonnet>
 *   node scripts/orchestrate/launch-worker.mjs check-model --wt <worktree-id> --model <opus|sonnet>
 *        [--instance <id>] [--cli <commandmatedev>]
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { allocateLog, itemProblem, workItemName } from './execution-key.mjs';
import { QUERY_TIMEOUT_MS, defaultRun, returnLineOf } from './wait-verify.mjs';
import { resolveInstanceThroughCli } from './resolve-instance.mjs';

/**
 * The value written for each contract model. `opus[1m]` keeps the 1M context
 * the global default used to give (`"opus"` alone drops it); `sonnet` resolves
 * to the current Sonnet (claude 2.1.284, #2955).
 */
export const MODEL_SETTINGS = { opus: 'opus[1m]', sonnet: 'sonnet' };
export const SETTINGS_FILE = path.join('.claude', 'settings.local.json');
/** Reads of `capture --json` before the model counts as unknown, and the pause between them. */
export const MODEL_READS = 3;
export const MODEL_READ_INTERVAL_SEC = 20;
/** Sessions started per send: the first and one restart. */
export const LAUNCH_ATTEMPTS = 2;
/** `send`'s exit code for a message that was not delivered (3-1's cold start). */
export const EXIT_NOT_DELIVERED = 99;
export const EXIT_MODEL_MISMATCH = 40;
export const EXIT_MODEL_UNKNOWN = 41;
export const EXIT_STOP_UNCONFIRMED = 42;
export const EXIT_AUTO_YES_UNCONFIRMED = 43;
export const EXIT_ROLE_CHANGED = 44;
/** A Command Code worktree that would stop on a confirmation screen (`permissions.defaultMode: ask`), or unreadable (#4238). */
export const EXIT_PERMISSION_ASK = 45;
/** Command Code's worktree settings, in the order they decide `permissions.defaultMode` (#4238). */
export const COMMAND_CODE_SETTINGS_FILES = [path.join('.commandcode', 'settings.local.json'), path.join('.commandcode', 'settings.json')];
/** The roster's tool id of Command Code (`command-code`, `command-code-2`, …). */
export const COMMAND_CODE_INSTANCE = 'command-code';
/** `send`'s exit code for a role condition that does not hold: nothing typed (`RoleExitCode.NOT_SENT`). */
export const EXIT_ROLE_NOT_SENT = 32;
/** `send`'s exit code for a role conflict such as a moved roster: nothing sent (`RoleExitCode.CONFLICT`). */
export const EXIT_ROLE_CONFLICT = 31;
/** `auto-yes --disable` + read-back attempts before the start, and the pause between them. */
export const DISARM_ATTEMPTS = 3;
export const DISARM_INTERVAL_SEC = 2;
/** Reads of the instance list after a kill before the stop counts as unconfirmed, and the pause between them. */
export const STOP_READS = 3;
export const STOP_READ_INTERVAL_SEC = 5;
/** `capture --json` reads of `sessionStatus: ready` in a row before the contract goes out, the most reads, and the pause. */
export const READY_STREAK = 2;
export const READY_MAX_POLLS = 30;
export const READY_POLL_SEC = 10;
/**
 * Issue #4476: reads of the composer after a starting message that was not confirmed, the
 * pause before each, and the clean reads in a row (`empty` / `ghost`) the contract waits for.
 */
export const COMPOSER_SETTLE_READS = 6;
export const COMPOSER_SETTLE_INTERVAL_SEC = 5;
export const COMPOSER_CLEAN_STREAK = 2;
/** `composerState` values that hold no text a person (or a lost send) typed (#1879). */
const COMPOSER_CLEAN_STATES = new Set(['empty', 'ghost']);
/** What a person does when the launch stops on the composer (Issue #4476, PM decision). */
export const COMPOSER_NEXT_STEP = '人が入力欄を確かめて消し、launch-worker を起動し直す';
/** Starts the session without handing it the contract: no work, no files, no Auto-Yes. */
export const INIT_MESSAGE =
  'セッションの起動とモデルの確認です（作業の依頼ではありません）。まだ何も実行せず、ファイルにも触らず、「OK」とだけ返してください。依頼は次のメッセージで送ります。';

/** Whether an instance id is a Command Code instance's (`command-code` or `command-code-<n>`). */
export function isCommandCodeInstance(instance) {
  return instance === COMMAND_CODE_INSTANCE || String(instance ?? '').startsWith(`${COMMAND_CODE_INSTANCE}-`);
}

/**
 * Whether the resolved target runs Command Code: the tool the server named
 * (`cliToolId`), as wait-verify's needsCompletionSignal reads it, so an alias
 * (`cc`) is Command Code too; a server that names no tool leaves the id's form.
 *
 * @param {{ instanceId: string, cliToolId?: string }} target
 */
export function isCommandCodeTarget({ instanceId, cliToolId }) {
  return cliToolId ? cliToolId === COMMAND_CODE_INSTANCE : isCommandCodeInstance(instanceId);
}

/** The roster's tool id of OpenCode V2 (`opencode-v2`, `opencode-v2-2`, …). */
export const OPENCODE_V2_INSTANCE = 'opencode-v2';

/**
 * Whether an instance id is an OpenCode V2 instance's: `opencode-v2` or
 * `opencode-v2-<n>` (digits only). An older server that resolves no
 * `cliToolId` leaves only this form to tell V2 from V1 (`opencode` is not V2).
 */
export function isOpencodeV2Instance(instance) {
  return instance === OPENCODE_V2_INSTANCE || /^opencode-v2-[0-9]+$/.test(String(instance ?? ''));
}

/**
 * Whether the resolved target runs OpenCode V2 (Issue #4878): the tool the
 * server named (`cliToolId`) decides, so an alias and a second instance are V2
 * too; a server that names no tool leaves the id's form. `opencode` (V1) is
 * not V2.
 *
 * @param {{ instanceId: string, cliToolId?: string }} target
 */
export function isOpencodeV2Target({ instanceId, cliToolId }) {
  return cliToolId ? cliToolId === OPENCODE_V2_INSTANCE : isOpencodeV2Instance(instanceId);
}

/**
 * An OpenCode V2 `--model` value: `<providerID>/<modelID>[#<variant>]`. The
 * character classes are copied from OPENCODE_V2_MODEL_PATTERN in
 * src/lib/cli-tools/opencode-v2-model.ts (this .mjs cannot import TypeScript);
 * only the variant is optional here — a value without one names the modelID to
 * match and is not passed to the CLI (the server refuses `--model` without a
 * variant). `modelID` runs from the first `/` to `#`
 * (`openrouter/anthropic/x#high` → `anthropic/x`).
 */
export const OPENCODE_V2_MODEL_PATTERN =
  /^([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._:/@+-]*)(?:#([A-Za-z0-9][A-Za-z0-9._-]*))?$/;
/** Same bound as MAX_OPENCODE_V2_MODEL_NAME_LENGTH in src/lib/cli-tools/opencode-v2-model.ts. */
export const MAX_OPENCODE_V2_MODEL_NAME_LENGTH = 128;

/**
 * Parse an OpenCode V2 `--model` value into its parts, or null when it is not
 * one (control characters, longer than 128 characters, or another shape).
 *
 * @returns {{ providerID: string, modelID: string, variant: string | null } | null}
 */
export function parseOpencodeV2Model(value) {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(value)) return null;
  if (value.length > MAX_OPENCODE_V2_MODEL_NAME_LENGTH) return null;
  const match = OPENCODE_V2_MODEL_PATTERN.exec(value);
  if (!match) return null;
  return { providerID: match[1], modelID: match[2], variant: match[3] ?? null };
}

/**
 * The model check for OpenCode V2 (Issue #4878): `capture --json`'s `model`
 * carries only the modelID (no providerID or variant), compared after trimming
 * both ends and exactly — a substring `includes` is not a match. With no
 * modelID (`--model -`) any readable model is `ok`.
 *
 * @param {string} got
 * @param {string | null} modelID
 * @returns {'ok' | 'unknown' | 'mismatch'}
 */
export function classifyOpencodeV2Model(got, modelID) {
  const reported = typeof got === 'string' ? got.trim() : '';
  if (!reported) return 'unknown';
  if (modelID === null) return 'ok';
  return reported === modelID ? 'ok' : 'mismatch';
}

/**
 * The starting message's error in one `capture --json` answer (Issue #4878):
 * `structuredEvents.lastEventDetail` or `closedDetail` is `error`. A
 * `lastEventAt` (ms) before the starting message was sent belongs to an
 * earlier conversation and is not counted; a timestamp that is missing or not
 * a number counts (fail toward not sending). A server that reports no
 * `structuredEvents` has no error to report (older server, proceed as before).
 *
 * @param {unknown} answer
 * @param {number} startedAt epoch ms when the starting message was sent
 * @returns {string | null} the field(s) that said error, or null
 */
export function startErrorOf(answer, startedAt) {
  const events = answer !== null && typeof answer === 'object' ? answer.structuredEvents : undefined;
  if (events === undefined || events === null) return null;
  const fields = [];
  if (events.lastEventDetail === 'error') fields.push('lastEventDetail');
  if (events.closedDetail === 'error') fields.push('closedDetail');
  if (fields.length === 0) return null;
  const at = events.lastEventAt;
  if (typeof at === 'number' && Number.isFinite(at) && at < startedAt) return null;
  return fields.join(' / ');
}

/** `--instance` (an id or an alias) resolved by the server, through the CLI the script was given (resolve-instance.mjs). */
export function defaultResolveTarget(run, cli, wt, selector) {
  return resolveInstanceThroughCli(run, cli, wt, selector, { timeoutMs: QUERY_TIMEOUT_MS, withTool: true });
}

/**
 * The `permissions.defaultMode` a Command Code session in `worktree` starts with
 * (#4238): the local settings' when it names one, else the shared settings'.
 * A file that is there but not a JSON object is an error: the mode cannot be
 * told, and `ask` is not ruled out.
 *
 * @returns {{ mode: string | null, file: string | null, error?: string }}
 */
export function commandCodePermissionMode(worktree) {
  for (const rel of COMMAND_CODE_SETTINGS_FILES) {
    const file = path.join(worktree, rel);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (text.trim() === '') continue;
    let settings = null;
    try {
      settings = JSON.parse(text);
    } catch {
      settings = null;
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return { mode: null, file, error: `${file} is not a JSON object` };
    }
    const mode = settings.permissions?.defaultMode;
    if (typeof mode === 'string' && mode.trim() !== '') return { mode: mode.trim(), file };
  }
  return { mode: null, file: null };
}

function defaultSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Write the contract's model into `<worktree>/.claude/settings.local.json`,
 * keeping its other keys. Refuses (throws, nothing written) when git does not
 * ignore the file — it would show in the diff and the scope gate — or when the
 * file is not a JSON object.
 *
 * @returns {{ file: string, value: string }}
 */
export function setModel(run, worktree, model) {
  const value = MODEL_SETTINGS[model];
  if (!value) throw Object.assign(new Error(`--model must be one of ${Object.keys(MODEL_SETTINGS).join(' / ')} (got ${model})`), { usage: true });
  const file = path.join(worktree, SETTINGS_FILE);
  const ignored = run('git', ['-C', worktree, 'check-ignore', '-q', SETTINGS_FILE]);
  if (ignored.status !== 0) throw Object.assign(new Error(`NOT ignored by git: ${file} (not written)`), { usage: true });
  let settings = {};
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() !== '') {
    try {
      settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      settings = null;
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw Object.assign(new Error(`${file} is not a JSON object (not written)`), { usage: true });
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ ...settings, model: value }, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
  return { file, value };
}

/**
 * The process's role in one `capture --json` answer (Issue #4115): its generation and
 * injection fingerprint, or null when it reports none (a server with no role layer,
 * a tool outside it). Read off the answers already being read, so a launch asks
 * `capture` no more often than it did.
 *
 * @returns {{ sessionGeneration: string, injectionFingerprint: string | null } | null}
 */
export function rolePinOf(answer) {
  const roleLaunch = answer?.roleLaunch;
  if (typeof roleLaunch?.sessionGeneration !== 'string') return null;
  // A fingerprint that is neither is not "no role".
  const { injectionFingerprint } = roleLaunch;
  return typeof injectionFingerprint === 'string' || injectionFingerprint === null ? roleLaunch : null;
}

/**
 * Whether the role read at the starting message still holds. Nothing to compare
 * (no pin was read) holds: such a server has no generation to change. A pin that
 * has gone away does not: the process it described is no longer known.
 */
export function rolePinHolds(pin, now) {
  if (pin === null) return true;
  return (
    now !== null &&
    pin.sessionGeneration === now.sessionGeneration &&
    pin.injectionFingerprint === now.injectionFingerprint
  );
}

/**
 * The `send` flags that pin a contract to the process {@link rolePinOf} read
 * (Issue #4116). None without a pin: such a server has no generation to compare.
 *
 * @returns {string[]}
 */
export function rolePinArgs(pin) {
  if (pin === null) return [];
  return [
    '--expect-role-generation',
    pin.sessionGeneration,
    ...(typeof pin.injectionFingerprint === 'string'
      ? ['--expect-role-fingerprint', pin.injectionFingerprint]
      : ['--expect-no-role']),
  ];
}

/** `ok` when the reported model is the contract's family, `unknown` when nothing is reported, else `mismatch`. */
export function classifyModel(got, want) {
  const reported = typeof got === 'string' ? got.trim().toLowerCase() : '';
  if (!reported) return 'unknown';
  return reported.includes(want) ? 'ok' : 'mismatch';
}

/**
 * The model the session reports (`capture --json`'s `model`), read up to
 * MODEL_READS times while it is empty or unreadable.
 *
 * With `waitRunning` (OpenCode V2 only, #4878), an empty model while
 * `sessionStatus` is `running` is not one of those reads: it re-reads every
 * READY_POLL_SEC, with the running waits of one call capped at
 * READY_MAX_POLLS × READY_POLL_SEC. Using the cap up reads as unreadable.
 * Non-running nulls, capture failures and broken JSON still count toward
 * MODEL_READS, MODEL_READ_INTERVAL_SEC apart.
 *
 * @returns {{ verdict: 'ok' | 'unknown' | 'mismatch', got: string }}
 */
export function checkModel({
  run,
  sleep,
  cli,
  wt,
  instance,
  want,
  onAnswer,
  classify = classifyModel,
  waitRunning = false,
}) {
  let got = '';
  let reads = 0;
  let runningWaitMs = 0;
  const runningWaitCapMs = READY_MAX_POLLS * READY_POLL_SEC * 1000;
  for (;;) {
    const out = run(cli, ['capture', wt, '--instance', instance, '--json']);
    let stop = false;
    let status = null;
    if (out.status === 0) {
      try {
        const answer = JSON.parse(out.stdout);
        stop = onAnswer?.(answer) === false;
        const model = answer?.model;
        got = typeof model === 'string' ? model.trim() : '';
        status = answer?.sessionStatus ?? null;
      } catch {
        got = '';
        status = null;
      }
    }
    if (stop || got) break;
    if (waitRunning && status === 'running') {
      if (runningWaitMs >= runningWaitCapMs) break;
      const pause = Math.min(READY_POLL_SEC * 1000, runningWaitCapMs - runningWaitMs);
      sleep(pause);
      runningWaitMs += pause;
      continue;
    }
    reads += 1;
    if (reads >= MODEL_READS) break;
    sleep(MODEL_READ_INTERVAL_SEC * 1000);
  }
  return { verdict: classify(got, want), got };
}

/** The instance's row of `instances --json`: the row, undefined when the list has none, null when it cannot be read. */
function readRow(run, cli, wt, instance) {
  const listed = run(cli, ['instances', wt, '--json']);
  if (listed.status !== 0) return null;
  try {
    const rows = JSON.parse(listed.stdout);
    return Array.isArray(rows) ? rows.find((row) => row?.instanceId === instance) : null;
  } catch {
    return null;
  }
}

/** true / false whether the instance's session runs, null when the list cannot be read. */
function readRunning(run, cli, wt, instance) {
  const row = readRow(run, cli, wt, instance);
  return row === null ? null : Boolean(row?.running);
}

/**
 * Whether a process that reports no role has to (Issue #4116), from its row as
 * {@link readRowWithRoles} read it. `capture --json` leaves `roleLaunch` out for two
 * opposite reasons: nothing here has roles, or this server has them and does not know
 * the process. A row with `role` is a server with roles, and only a tool outside them
 * needs no pin. A row without it is an older server or CLI, neither of which can pin.
 *
 * @returns {boolean}
 */
export function roleEvidenceRequired(row) {
  return Boolean(row?.role) && row.role.effectiveNext?.source !== 'unsupported';
}

/**
 * The instance's row with its role (Issue #4116): `--require-roles` fails the list
 * rather than leave `role` out, so "could not be read" cannot pass for "none here".
 * Only an answer naming the route as missing, or a CLI not knowing the flag, is an
 * older one, and the plain list then says the rest. Same answers as {@link readRow}.
 */
function readRowWithRoles(run, cli, wt, instance) {
  const listed = run(cli, ['instances', wt, '--json', '--require-roles']);
  let answer = null;
  try {
    answer = JSON.parse(listed.stdout);
  } catch {
    answer = null;
  }
  if (listed.status === 0) return Array.isArray(answer) ? answer.find((row) => row?.instanceId === instance) : null;
  const older = answer?.error === 'role_api_unavailable' || String(listed.stderr ?? '').includes('unknown option');
  return older ? readRow(run, cli, wt, instance) : null;
}

/**
 * Turn the instance's Auto-Yes off and read it back off (#3883 N7). The grant
 * belongs to the worktree × instance, not to a session: a session that is not
 * running does not mean it is off, and the poller keeps it for the next
 * session. `instances --json` reads `autoYes` from the state store, with or
 * without a session; only a readable row with `autoYes` not true is "off".
 *
 * @returns {{ ok: boolean, detail: string, row?: object }} `row` is what read it back off
 */
export function disarmAutoYes({ run, sleep, cli, wt, instance }) {
  let detail = '';
  for (let attempt = 1; attempt <= DISARM_ATTEMPTS; attempt++) {
    const off = run(cli, ['auto-yes', wt, '--disable', '--instance', instance]);
    if (off.status !== 0) {
      detail = `auto-yes --disable exit=${off.status} ${String(off.stderr ?? '').trim().split('\n').pop() ?? ''}`.trim();
    } else {
      const row = readRowWithRoles(run, cli, wt, instance);
      if (row && row.autoYes !== true) return { ok: true, detail: 'off', row };
      detail = row === null ? 'instance list or its roles unreadable after --disable' : row === undefined ? `${instance} not in the instance list` : 'still on after --disable';
    }
    if (attempt < DISARM_ATTEMPTS) sleep(DISARM_INTERVAL_SEC * 1000);
  }
  return { ok: false, detail: `${detail} (after ${DISARM_ATTEMPTS} attempts)` };
}

/**
 * Stop the instance's session if one is running (the model is read only when a
 * session starts) and confirm it stopped: the kill exits 0 and the list then
 * reads the instance as not running. The kill API leaves the session alive and
 * answers 500 when it cannot stop it (kill-session/route.ts), so neither the
 * request alone nor an unreadable list counts as stopped.
 *
 * @returns {{ ok: boolean, killed: boolean, detail: string }}
 */
export function stopSession({ run, sleep, cli, wt, instance }) {
  const before = readRunning(run, cli, wt, instance);
  if (before === false) return { ok: true, killed: false, detail: 'not running' };
  const kill = run(cli, ['instances', wt, 'kill', instance]);
  // Unreadable before: the kill may fail only because nothing ran; the list after decides.
  if (before === true && kill.status !== 0) {
    return { ok: false, killed: true, detail: `kill exit=${kill.status} ${String(kill.stderr ?? '').trim().split('\n').pop() ?? ''}`.trim() };
  }
  let after = null;
  for (let read = 1; read <= STOP_READS; read++) {
    after = readRunning(run, cli, wt, instance);
    if (after === false) return { ok: true, killed: true, detail: `kill exit=${kill.status}` };
    if (read < STOP_READS) sleep(STOP_READ_INTERVAL_SEC * 1000);
  }
  return { ok: false, killed: true, detail: `kill exit=${kill.status}, ${after === null ? 'instance list unreadable' : 'still running'} after ${STOP_READS} reads` };
}

/** Wait until the session reads `sessionStatus: ready` READY_STREAK times in a row; false if it never does. */
export function waitReady({ run, sleep, cli, wt, instance, onAnswer }) {
  let streak = 0;
  for (let poll = 1; poll <= READY_MAX_POLLS; poll++) {
    const out = run(cli, ['capture', wt, '--instance', instance, '--json']);
    let status = null;
    try {
      const answer = out.status === 0 ? JSON.parse(out.stdout) : null;
      if (answer !== null && onAnswer?.(answer) === false) return false;
      status = answer?.sessionStatus ?? null;
    } catch {
      status = null;
    }
    streak = status === 'ready' ? streak + 1 : 0;
    if (streak >= READY_STREAK) return true;
    if (poll < READY_MAX_POLLS) sleep(READY_POLL_SEC * 1000);
  }
  return false;
}

/**
 * How the turn on this `capture --json` answer ended (Issue #4532), read from the
 * visible rows the same way `.claude/skills/orchestrate-monitor/scripts/monitor-lib.sh`
 * reads them (JSON-unescaped rows of the longer of content / realtimeSnippet, ANSI
 * stripped). The goal now asks for a return line as the turn's LAST line:
 *
 *   DONE: #<N> <sha> verify exit <n>   /   WAIT: <reason>   /   STOP: <reason>
 *
 * An ending is anchored at the line start because the goal text itself names all
 * three shapes and scrolls into the pane — a substring match would read the
 * instructions as an ending. `IMPL_COMPLETED` is a shape-OUTSIDE ending: a task
 * sent before #4532 still ends with it, and it must be NAMED, never read as
 * completion. The DONE shape is wait-verify's `DONE_LINE_RE` (#4532 review): one
 * definition for both readers, with a 7-40 hex sha, so this report and the
 * completion signal cannot disagree about what a DONE is.
 *
 * @returns {{ kind: 'DONE' | 'WAIT' | 'STOP' | 'SHAPE_OUTSIDE' | 'none', line: string }}
 */
export function endingOfAnswer(answer) {
  const text = [answer?.content, answer?.realtimeSnippet]
    .filter((value) => typeof value === 'string')
    .sort((a, b) => b.length - a.length)[0];
  if (typeof text !== 'string') return { kind: 'none', line: '' };
  // The escaped form a `capture --json` string can carry, unescaped; then the
  // rows go through wait-verify's returnLineOf — the one row normalization
  // (#4532 S10: claude's diff panel to the right of a row is cut off) and the
  // one scan the monitor runs too.
  const rows = text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\\u00[aA]0/g, ' ')
    .replace(/\\"/g, '"')
    .replace(/\\n/g, '\n');
  return returnLineOf(rows);
}

/**
 * The complaint a launch logs when the session it started already shows a
 * shape-outside ending — the goal asked for a return line, and `IMPL_COMPLETED`
 * alone is not one (#4532). Null when there is nothing out of shape. It is a
 * report: nothing here decides completion, and nothing is sent differently.
 *
 * @returns {string | null}
 */
export function shapeOutsideWarning(answer, where) {
  const ending = endingOfAnswer(answer);
  if (ending.kind !== 'SHAPE_OUTSIDE') return null;
  return `${where}: the session shows IMPL_COMPLETED, which is not a return line (#4532) — not completion; it is the old ending`;
}

/**
 * One `capture --json` answer's composer, as the leftover check reads it (Issue #4476).
 * Only `empty` / `ghost` are clean. A key that is not there at all is an older server
 * (`legacy`); anything else that is not `content` — `no_composer`, `unsupported_tool`, a
 * state this script does not know, a value of the wrong type, no answer — says nothing
 * about the composer (`unreadable`).
 *
 * @returns {{ kind: 'clean' | 'content' | 'legacy' | 'unreadable', state: string, text: string }}
 */
export function composerReading(answer) {
  if (answer === null || typeof answer !== 'object') return { kind: 'unreadable', state: 'unreadable', text: '' };
  if (!('composerState' in answer)) return { kind: 'legacy', state: '-', text: '' };
  const state = answer.composerState;
  if (typeof state !== 'string') return { kind: 'unreadable', state: `invalid:${typeof state}`, text: '' };
  if (COMPOSER_CLEAN_STATES.has(state)) return { kind: 'clean', state, text: '' };
  if (state === 'content') return { kind: 'content', state, text: typeof answer.composerText === 'string' ? answer.composerText : '' };
  // `unsupported_tool` included: the model path that reads this is Claude's, whose composer is measured.
  return { kind: 'unreadable', state, text: '' };
}

/** The text with ANSI sequences and every whitespace character taken out: wrapping and indent proof. */
function squashComposerText(text) {
  // eslint-disable-next-line no-control-regex
  return String(text ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\s+/g, '');
}

/**
 * I6 (Issue #4476): the shortest beginning of the starting message that the stop's log calls
 * "the rest of the starting message", in characters after {@link squashComposerText}. Shorter
 * text — `OK`, one character — is what a person may type on their own. It only words the log:
 * nothing is cleared, whatever the composer holds.
 */
export const STARTING_MESSAGE_MIN_CHARS = 20;

/**
 * Whether composer text looks like the starting message as far as it was drawn (Issue #4476,
 * I6): with ANSI and whitespace taken out, a BEGINNING of it of {@link STARTING_MESSAGE_MIN_CHARS}
 * characters or more (the whole of a message shorter than that). A piece from inside it, a
 * short match, or anything else is "other text". Used for the log only.
 */
export function isStartingMessageText(text, message = INIT_MESSAGE) {
  const shown = squashComposerText(text);
  const whole = squashComposerText(message);
  if (shown === '') return false;
  if ([...whole].length < STARTING_MESSAGE_MIN_CHARS) return shown === whole;
  return [...shown].length >= STARTING_MESSAGE_MIN_CHARS && whole.startsWith(shown);
}

/**
 * Whether the composer is clean before the contract, after a starting message that was not
 * confirmed (Issue #4476). That message may sit unsent in the composer — claude drew it late
 * and its Enter did nothing — and the contract's `send` would then refuse `composer-not-empty`
 * (#1880) on every try. Nothing here clears it, types into it or submits it (PM decision
 * s8/pm-reply-4476-redesign: a clear needs a destination this script cannot prove is the one
 * it read; a person can).
 *
 * `answer` (the last ready read) is the first reading; the composer is read again up to
 * {@link COMPOSER_SETTLE_READS} times, {@link COMPOSER_SETTLE_INTERVAL_SEC} apart, until
 * {@link COMPOSER_CLEAN_STREAK} readings in a row are `empty` / `ghost` — the first one too.
 *
 *   - `unknown`: the first answer has no `composerState` key (a server older than #1879) — the
 *     caller goes on as before;
 *   - `clean`: clean readings in a row;
 *   - `replaced`: `role()` says `changed` — a generation or fingerprint read that differs from
 *     the one the starting message started (#4115); the caller's role check stops it. A read
 *     whose role record is missing (`role()` says `missing`) is not that: it counts as a read
 *     that says nothing (not clean), so it ends in `held` if it lasts;
 *   - `held`: no clean streak within the reads. `last` is the last reading that was not clean
 *     (text, or a state that says nothing: `no_composer`, unknown, wrong type, a failed read).
 *
 * @returns {{ verdict: 'unknown' | 'clean' | 'replaced' | 'held', state: string,
 *   last: { kind: string, state: string, text: string } | null,
 *   final: { kind: string, state: string, text: string } }} `last` the latest reading that was not clean, `final` the last one
 */
export function settleLeftoverComposer({ run, sleep, cli, wt, instance, answer, role = () => 'holds', onAnswer }) {
  let reading = composerReading(answer);
  if (reading.kind === 'legacy') return { verdict: 'unknown', state: reading.state, last: null, final: reading };
  let last = null;
  let streak = 0;
  for (let read = 0; read <= COMPOSER_SETTLE_READS; read++) {
    if (read > 0) {
      sleep(COMPOSER_SETTLE_INTERVAL_SEC * 1000);
      let now = null;
      try {
        // A capture that cannot even start (ENOENT, a timeout) is a read that says nothing, like a failed one.
        const out = run(cli, ['capture', wt, '--instance', instance, '--json'], { timeoutMs: QUERY_TIMEOUT_MS });
        now = out.status === 0 ? JSON.parse(out.stdout) : null;
      } catch {
        now = null;
      }
      if (now !== null && typeof now === 'object') onAnswer?.(now);
      reading = composerReading(now);
      // A key that went missing after the first answer is not "an older server".
      if (reading.kind === 'legacy') reading = { kind: 'unreadable', state: 'missing', text: '' };
    }
    const roleNow = role();
    // A generation or fingerprint read that differs (#4115): the caller's role check stops it, as before.
    if (roleNow === 'changed') return { verdict: 'replaced', state: reading.state, last, final: reading };
    // No role record in this read (a server restarted under a live session, say): which process
    // this is cannot be told, so the read counts for nothing — not clean, not "replaced".
    if (roleNow === 'missing') reading = { kind: 'unreadable', state: 'roleLaunch missing', text: '' };
    if (reading.kind === 'clean') {
      streak += 1;
      if (streak >= COMPOSER_CLEAN_STREAK) return { verdict: 'clean', state: reading.state, last, final: reading };
      continue;
    }
    streak = 0;
    last = reading;
  }
  return { verdict: 'held', state: reading.state, last, final: reading };
}

/**
 * What the composer held when the launch stopped on it, for the stop's log (Issue #4476): the
 * latest reading that was not clean — the rest of the starting message or other text (I6 only
 * words it), text not reported, or a composer not read — and the last read itself.
 */
function describeHeldComposer(last, final) {
  const lastRead = `last read ${final?.state ?? '-'}`;
  if (last === null) return `it read clean, but not ${COMPOSER_CLEAN_STREAK} times in a row (${lastRead})`;
  if (last.kind !== 'content') return `the composer cannot be read (${last.state}; ${lastRead})`;
  if (!last.text) return `it holds text, but its text was not reported (composerText empty or not a string; ${lastRead})`;
  const kind = isStartingMessageText(last.text) ? 'looks like the rest of the starting message' : 'other text';
  return `it holds "${composerHead(last.text)}" (${kind}; ${lastRead})`;
}

/** The first characters of a composer's text, on one line, for a log. */
function composerHead(text) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

/**
 * The `--duration` format the CLI accepts (Issue #3913): `1h`〜`24h`, whole
 * hours. A copy of AUTO_YES_DURATION_FLAG_PATTERN in
 * src/config/auto-yes-duration.ts (this .mjs cannot import TypeScript);
 * tests/unit/scripts/orchestrate/launch-worker-duration-3913.test.ts keeps the
 * two equal.
 */
export const DURATION_FLAG_PATTERN = /^(?:[1-9]|1[0-9]|2[0-4])h$/;

const USAGE = `Usage:
  node scripts/orchestrate/launch-worker.mjs send --run-dir <dir> --issue <N> [--item <work item>]
       --wt <worktree-id> --worktree <path> --instance <agent> --contract <file>
       [--model <opus|sonnet|->|<providerID>/<modelID>[#<variant>]] [--duration <1h..24h>] [--cli <commandmatedev>]
  node scripts/orchestrate/launch-worker.mjs set-model --worktree <path> --model <opus|sonnet>
  node scripts/orchestrate/launch-worker.mjs check-model --wt <worktree-id> --model <opus|sonnet> [--instance <id>] [--cli <commandmatedev>]`;

const FLAGS = {
  '--run-dir': 'runDir',
  '--issue': 'issue',
  '--item': 'item',
  '--wt': 'wt',
  '--worktree': 'worktree',
  '--instance': 'instance',
  '--contract': 'contract',
  '--model': 'model',
  '--duration': 'duration',
  '--cli': 'cli',
};
const REQUIRED = {
  send: ['--run-dir', '--issue', '--wt', '--worktree', '--instance', '--contract'],
  'set-model': ['--worktree', '--model'],
  'check-model': ['--wt', '--model'],
};

export function parseArgs(argv) {
  const command = argv[0];
  if (!REQUIRED[command]) return { error: `unknown command: ${command ?? '(none)'}` };
  const options = { command, cli: 'commandmatedev', duration: '3h', model: '-', instance: command === 'check-model' ? 'claude' : undefined };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (FLAGS[arg] && i + 1 < argv.length) options[FLAGS[arg]] = argv[++i];
    else return { error: `unknown or incomplete argument: ${arg}` };
  }
  for (const flag of REQUIRED[command]) {
    if (!options[FLAGS[flag]] || (flag === '--model' && options.model === '-')) return { error: `${flag} is required` };
  }
  const models = command === 'send' ? ['-', ...Object.keys(MODEL_SETTINGS)] : Object.keys(MODEL_SETTINGS);
  const opencodeV2Model = command === 'send' && !models.includes(options.model) && parseOpencodeV2Model(options.model) !== null;
  if (!models.includes(options.model) && !opencodeV2Model) {
    const allowed = command === 'send' ? `${models.join(' / ')} or <providerID>/<modelID>[#<variant>]` : models.join(' / ');
    return { error: `--model must be one of ${allowed} (got ${options.model})` };
  }
  if (command === 'send') {
    if (!/^[1-9]\d*$/.test(options.issue)) return { error: `--issue must be a positive integer (got ${options.issue})` };
    if (!DURATION_FLAG_PATTERN.test(options.duration)) return { error: `--duration must be 1h..24h in whole hours (got ${options.duration})` };
    const badItem = itemProblem(options.item);
    if (badItem) return { error: badItem };
  }
  return { options };
}

/**
 * @param {string[]} argv
 * @param {{
 *   run?: (command: string, args: string[], opts?: { cwd?: string, timeoutMs?: number }) => { status: number, stdout: string, stderr: string },
 *   resolveTarget?: typeof defaultResolveTarget,
 *   sleep?: (ms: number) => void,
 *   now?: () => number,
 *   out?: (line: string) => void,
 *   log?: (line: string) => void,
 *   error?: (line: string) => void,
 * }} [deps]
 * @returns {number} exit code
 */
export function main(argv, deps = {}) {
  const { run = defaultRun, sleep = defaultSleep, now = Date.now } = deps;
  // stdout carries the task id (send) or the model (check-model) only; everything else goes to stderr.
  const out = deps.out ?? ((line) => console.log(line));
  const log = deps.log ?? ((line) => console.error(line));
  const error = deps.error ?? ((line) => console.error(line));

  const parsed = parseArgs(argv);
  if (parsed.error) {
    error(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  const o = parsed.options;
  try {
    if (o.command === 'set-model') {
      const { file, value } = setModel(run, o.worktree, o.model);
      log(`model ${value} -> ${file}`);
      return 0;
    }
    if (o.command === 'check-model') {
      const { verdict, got } = checkModel({ run, sleep, cli: o.cli, wt: o.wt, instance: o.instance, want: o.model });
      log(`model ${verdict === 'ok' ? 'ok' : verdict.toUpperCase()} want=${o.model} got=${got || '-'}`);
      out(got);
      return verdict === 'ok' ? 0 : verdict === 'mismatch' ? EXIT_MODEL_MISMATCH : EXIT_MODEL_UNKNOWN;
    }

    // One id for everything that follows (the stop, Auto-Yes, the sends), and the tool behind it:
    // an alias of a Command Code instance gets the Command Code checks (#4238 review). Unresolvable, nothing is sent.
    const target = (deps.resolveTarget ?? defaultResolveTarget)(run, o.cli, o.wt, o.instance);
    if ('error' in target) {
      error(`cannot resolve --instance '${o.instance}' in ${o.wt}: ${target.error} (nothing sent)`);
      return 2;
    }
    const given = o.instance;
    o.instance = target.instanceId;
    if (given !== o.instance) log(`instance ${given} -> ${o.instance}${target.cliToolId ? ` (${target.cliToolId})` : ''}`);
    const commandCode = isCommandCodeTarget(target);
    const opencodeV2 = isOpencodeV2Target(target);
    /** OpenCode V2's parsed `--model` (#4878); null for `--model -` and for other seats. */
    let v2Model = null;
    if (opencodeV2) {
      if (o.model !== '-') {
        v2Model = parseOpencodeV2Model(o.model);
        if (v2Model === null) {
          error(
            `--model ${o.model} is not an OpenCode V2 model; ${o.instance} (OpenCode V2) takes --model - or <providerID>/<modelID>[#<variant>] (nothing sent)\n${USAGE}`
          );
          return 2;
        }
      }
    } else if (!commandCode && !['-', ...Object.keys(MODEL_SETTINGS)].includes(o.model)) {
      error(`--model ${o.model} is an OpenCode V2 model; ${o.instance} takes ${['-', ...Object.keys(MODEL_SETTINGS)].join(' / ')} (nothing sent)\n${USAGE}`);
      return 2;
    }

    const issue = Number(o.issue);
    const workItem = workItemName(issue, o.item);
    const ctx = { run, sleep, cli: o.cli, wt: o.wt, instance: o.instance };
    /** Send and keep the output in files of this send's own; the first stdout line is the task id. */
    const sendTo = (prefix, args) => {
      const { file: outFile } = allocateLog(o.runDir, prefix, workItem, '.out');
      const sent = run(o.cli, ['send', o.wt, ...args]);
      fs.writeFileSync(outFile, sent.stdout);
      fs.writeFileSync(outFile.replace(/\.out$/, '.err'), sent.stderr);
      return { ...sent, taskId: sent.stdout.split('\n')[0].trim(), name: path.basename(outFile) };
    };
    /** Stop and confirm, or say the stop is unconfirmed (the caller then sends nothing more). */
    const stopped = (why) => {
      const stop = stopSession(ctx);
      if (stop.ok) {
        if (stop.killed) log(`stopped ${o.instance} of ${o.wt}: ${why} (${stop.detail})`);
        return true;
      }
      log(`stop UNCONFIRMED ${o.instance} of ${o.wt}: ${why} (${stop.detail}); nothing more is sent — stop it by hand`);
      return false;
    };
    const contractArgs = ['--contract', o.contract, '--instance', o.instance, '--auto-yes', '--duration', o.duration];

    if (commandCode) {
      // No Claude model for Command Code (#4238): nothing goes to .claude/, and a model given is a mistake of the caller.
      if (o.model !== '-') {
        error(`--model ${o.model}: Command Code takes --model - (${o.instance}; nothing sent)\n${USAGE}`);
        return 2;
      }
      const permission = commandCodePermissionMode(o.worktree);
      if (permission.error || permission.mode === 'ask') {
        const why = permission.error ?? `permissions.defaultMode is ask in ${permission.file}`;
        log(`permission ASK ${o.instance} of ${o.wt}: ${why}; it would stop on a confirmation screen even under Auto-Yes. nothing is sent — set another mode and send again`);
        return EXIT_PERMISSION_ASK;
      }
      log(`permission ok ${o.instance} of ${o.wt}: defaultMode=${permission.mode ?? '(not set)'} (${permission.file ?? 'no .commandcode settings'})`);
      // The mode is read when the session starts: a session started under `ask` keeps it after the
      // settings are fixed, and the send would reuse it. Stopped first, so the send starts one on the mode read above.
      if (!stopped('Command Code reads its permissions when the session starts')) return EXIT_STOP_UNCONFIRMED;
    }
    if (o.model === '-' && !opencodeV2) {
      const sent = sendTo('send', contractArgs);
      log(`send exit=${sent.status} issue=${workItem} task=${sent.taskId || '-'} (${sent.name})`);
      if (sent.taskId) out(sent.taskId);
      return sent.status;
    }
    for (let attempt = 1; attempt <= LAUNCH_ATTEMPTS; attempt++) {
      // The model is read when the session starts: stop a running one, write the model, start it without the contract.
      if (!stopped(opencodeV2 ? 'before the starting message' : 'before writing the model')) return EXIT_STOP_UNCONFIRMED;
      // A grant left on would answer the starting session's screens before its model is known.
      const disarm = disarmAutoYes(ctx);
      if (!disarm.ok) {
        log(`auto-yes UNCONFIRMED ${o.instance} of ${o.wt}: ${disarm.detail}; nothing is sent — turn it off by hand`);
        return EXIT_AUTO_YES_UNCONFIRMED;
      }
      if (!opencodeV2) {
        const { value } = setModel(run, o.worktree, o.model);
        log(`model ${value} -> ${path.join(o.worktree, SETTINGS_FILE)}`);
      }
      // OpenCode V2 (#4878): `--model` goes only to the starting message and only with a variant
      // (a value without one is refused by the server); the contract's send never carries one.
      const initStartedAt = now();
      const init = sendTo('send-init', [
        INIT_MESSAGE,
        '--instance', o.instance,
        ...(opencodeV2 && v2Model?.variant ? ['--model', o.model] : []),
        '--allow-extra-session',
      ]);
      log(`start exit=${init.status} issue=${workItem} (${init.name}, no contract, no Auto-Yes)`);
      // 99 = the message was not delivered (initialization timeout / prompt not ready / composer-not-empty), but the
      // session may be up: the starting message asks for no work, so a model read off the screen is as good (#3904).
      if (init.status !== 0 && init.status !== EXIT_NOT_DELIVERED) return init.status;
      // The role is what the starting message started (Issue #4115): the last answer
      // of the model check fixes it, and the last answer before the contract must agree.
      let rolePin = null;
      /** The starting-message error read off a `capture --json` answer (#4878, I9), latched for this attempt. */
      let startFailure = null;
      const noteStart = (answer) => {
        if (!opencodeV2 || startFailure) return;
        startFailure = startErrorOf(answer, initStartedAt);
      };
      const { verdict, got } = checkModel({
        ...ctx,
        want: o.model,
        ...(opencodeV2 ? { waitRunning: true, classify: (reported) => classifyOpencodeV2Model(reported, v2Model ? v2Model.modelID : null) } : {}),
        onAnswer: (answer) => {
          rolePin = rolePinOf(answer);
          noteStart(answer);
          return startFailure ? false : undefined;
        },
      });
      if (startFailure) {
        log(`start FAILED ${o.instance} of ${o.wt}: structuredEvents reported error (${startFailure}) after the starting message; contract not sent`);
        return stopped('the starting message reported error') ? 1 : EXIT_STOP_UNCONFIRMED;
      }
      if (init.status !== 0 && got) {
        const note = `start exit=${init.status} but the prompt was reached (model read: ${got}); continuing\n`;
        fs.appendFileSync(path.join(o.runDir, `${init.name.replace(/\.out$/, '')}.err`), note);
        log(`start exit=${init.status} issue=${workItem}: ${note.trim()}`);
      }
      const wantShown = opencodeV2 ? (v2Model ? v2Model.modelID : '-') : o.model;
      log(
        `model ${verdict === 'ok' ? 'ok' : verdict.toUpperCase()} issue=${workItem} want=${wantShown} got=${got || '-'} attempt=${attempt}` +
          (opencodeV2 ? '; 課金先（providerID）と variant は確かめていない' : '')
      );
      if (verdict !== 'ok') {
        // Not the contract's model (or not known to be): the contract does not go to this session.
        if (!stopped(`model ${verdict} on attempt ${attempt}`)) return EXIT_STOP_UNCONFIRMED;
        if (attempt === LAUNCH_ATTEMPTS) return verdict === 'mismatch' ? EXIT_MODEL_MISMATCH : EXIT_MODEL_UNKNOWN;
        continue;
      }
      let roleNow = rolePin;
      let lastAnswer = null;
      const readAnswer = (answer) => {
        lastAnswer = answer;
        roleNow = rolePinOf(answer);
        noteStart(answer);
        return startFailure ? false : undefined;
      };
      const ready = waitReady({ ...ctx, onAnswer: readAnswer });
      if (startFailure) {
        log(`start FAILED ${o.instance} of ${o.wt}: structuredEvents reported error (${startFailure}) after the starting message; contract not sent`);
        return stopped('the starting message reported error') ? 1 : EXIT_STOP_UNCONFIRMED;
      }
      if (!ready) {
        log(`not ready: ${o.instance} of ${o.wt} did not read ready ${READY_STREAK} times in a row after the starting message; contract not sent`);
        return stopped('not ready after the starting message') ? 1 : EXIT_STOP_UNCONFIRMED;
      }
      if (init.status !== 0) {
        // Issue #4476: the starting message that was not confirmed may sit unsent in the composer,
        // and the contract's send would refuse it (#1880) on every try. The composer is read, never
        // cleared, typed into or submitted (the message may have gone): two clean reads, or a stop
        // that leaves the session as it is for a person to look at.
        // The re-reads keep the role read before them when one comes back without a record: a
        // missing record says nothing about the process (it is not "another process").
        let roleMissing = false;
        const leftover = settleLeftoverComposer({
          ...ctx,
          answer: lastAnswer,
          // A process replaced since the model check: the role check below stops it, as before.
          role: () => (roleMissing ? 'missing' : rolePinHolds(rolePin, roleNow) ? 'holds' : 'changed'),
          onAnswer: (answer) => {
            lastAnswer = answer;
            const pin = rolePinOf(answer);
            roleMissing = rolePin !== null && pin === null;
            if (!roleMissing) roleNow = pin;
          },
        });
        const errFile = path.join(o.runDir, `${init.name.replace(/\.out$/, '')}.err`);
        const record = (line) => {
          fs.appendFileSync(errFile, `${line}\n`);
          log(line);
        };
        if (leftover.verdict === 'unknown') {
          log(`composer UNKNOWN ${o.instance} of ${o.wt}: the server reports no composerState; contract sent as before`);
        } else if (leftover.verdict === 'clean') {
          record(`composer CLEAN ${o.instance} of ${o.wt} after start exit=${init.status}: ${COMPOSER_CLEAN_STREAK} clean reads in a row (${leftover.state})`);
        } else if (leftover.verdict === 'held') {
          // Not killed: the composer is what a person has to look at (PM decision).
          record(
            `composer NOT CLEAN ${o.instance} of ${o.wt} after start exit=${init.status}: ${describeHeldComposer(leftover.last, leftover.final)}; ` +
              `not ${COMPOSER_CLEAN_STREAK} clean reads in a row within ${COMPOSER_SETTLE_READS} reads; nothing cleared, session left running; ` +
              `contract not sent. 次の手: ${COMPOSER_NEXT_STEP}`
          );
          return 1;
        }
        // `replaced` falls to the role check below, which stops the session.
      }
      if (!rolePinHolds(rolePin, roleNow)) {
        log(`role changed: ${o.instance} of ${o.wt} is not the process the starting message started; contract not sent`);
        return stopped('role changed after the starting message') ? EXIT_ROLE_CHANGED : EXIT_STOP_UNCONFIRMED;
      }
      // Issue #4532: a session that already shows the OLD ending is named here, from
      // the answer already read (`lastAnswer`) — no extra capture. It changes nothing
      // that is sent: it is a report, so an operator is not left believing
      // `IMPL_COMPLETED` is a return line.
      const shapeOutside = shapeOutsideWarning(lastAnswer, `${o.instance} of ${o.wt}`);
      if (shapeOutside) log(shapeOutside);
      if (roleNow === null && roleEvidenceRequired(disarm.row)) {
        log(`role unknown: the server has no record of what ${o.instance} of ${o.wt} was started with; contract not sent`);
        return stopped('no record of the role it started with') ? EXIT_ROLE_CHANGED : EXIT_STOP_UNCONFIRMED;
      }
      const sent = sendTo('send', [...contractArgs, ...rolePinArgs(roleNow)]);
      log(`send exit=${sent.status} issue=${workItem} task=${sent.taskId || '-'} (${sent.name})`);
      if (sent.taskId) out(sent.taskId);
      if ((sent.status === EXIT_ROLE_NOT_SENT || sent.status === EXIT_ROLE_CONFLICT) && roleNow !== null) {
        // Refused with nothing typed, and the `send` withdrew the grant it armed. One still
        // on is someone else's, or could not be told apart: not this script's to cut.
        const row = readRow(run, o.cli, o.wt, o.instance);
        if (row?.autoYes !== false) {
          log(`auto-yes still on or unread: ${o.instance} of ${o.wt} (see ${sent.name.replace(/\.out$/, '.err')}); left as it is`);
        }
        if (sent.status === EXIT_ROLE_CONFLICT) {
          log(`roster changed: ${o.instance} of ${o.wt}; contract not sent`);
          return sent.status;
        }
        log(`role changed: ${o.instance} of ${o.wt} is not the process the contract was pinned to; contract not sent`);
        return stopped('the contract was pinned to another process') ? EXIT_ROLE_CHANGED : EXIT_STOP_UNCONFIRMED;
      }
      return sent.status;
    }
    return 1;
  } catch (err) {
    error(err instanceof Error ? err.message : String(err));
    return err?.usage ? 2 : 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exit(main(process.argv.slice(2)));
