/**
 * CLI Command Executor (non-interactive mode)
 * Issue #294: Executes CLI tool commands for scheduled executions
 * Issue #379: Added OpenCode support (opencode run)
 * Issue #2974: Added OpenCode V2 support (opencode2 run --standalone)
 *
 * Supported tools: claude, codex, gemini, vibe-local, opencode, copilot, antigravity, command-code,
 * opencode-v2
 *
 * Security:
 * - Uses execFile (not exec) to prevent shell injection
 * - Sanitizes environment variables via env-sanitizer.ts
 * - Limits output size to prevent memory exhaustion
 * - Enforces execution timeout
 * - Validates cliToolId against ALLOWED_CLI_TOOLS whitelist [SEC-001]
 */

import { execToolProcess } from './exec-tool-process';
import {
  CLAUDE_UAT_SETTING_SOURCES,
  isUatIsolationEnabled,
  UatIsolationLaunchRefusedError,
} from '@/config/uat-isolation';
import { sanitizeEnvForChildProcess } from '@/lib/security/env-sanitizer';
import { stripAnsi } from '@/lib/detection/cli-patterns';
import { CLI_TOOL_IDS } from '@/lib/cli-tools/types';
import {
  COPILOT_PERMISSIONS,
  COMMAND_CODE_PERMISSIONS,
  COMMAND_CODE_YOLO_PERMISSION,
  OPENCODE_V2_AUTO_PERMISSION,
  type CopilotPermission,
  type CommandCodePermission,
} from '@/config/schedule-config';
import type { OpencodeRunOptions } from '@/types/cmate';
import {
  OPENCODE_V2_BINARY_NAME,
  resolveOpencodeV2Executable,
} from '@/lib/cli-tools/opencode-executable';
import { getOrInitGlobal } from '../global-state';
import { RUN_ORIGIN_ENV } from '@/lib/tool-policy/policy';

// =============================================================================
// Constants
// =============================================================================

/**
 * Maximum output buffer size for execFile (10MB).
 *
 * Issue #719: 暫定緩和（1MB → 10MB）。
 * execFile はバッファリング方式であり、CLI 出力が膨らむ運用ケースで
 * `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` を頻発させていたため一時的に拡張。
 * 根本対策（spawn + rolling buffer 化）は別Issueで対応する。
 */
export const MAX_OUTPUT_SIZE = 10 * 1024 * 1024;

/** Maximum output size stored in DB (100KB) */
export const MAX_STORED_OUTPUT_SIZE = 100 * 1024;

/** Execution timeout in milliseconds (30 minutes, Issue #3107; was 15) */
export const EXECUTION_TIMEOUT_MS = 30 * 60 * 1000;

/** Maximum message length sent to claude -p */
export const MAX_MESSAGE_LENGTH = 10000;

/** Allowed CLI tool identifiers for scheduled execution [DR2-002] derived from CLI_TOOL_IDS */
export const ALLOWED_CLI_TOOLS: Set<string> = new Set(CLI_TOOL_IDS);

/**
 * Get the actual executable command for a CLI tool.
 * Most tools use the tool ID as the command name, but some (like copilot)
 * use a different base command (e.g., 'gh' for copilot).
 * [DR2-001][SEC4-008]
 *
 * @param cliToolId - CLI tool identifier
 * @returns Actual command to execute
 */
export function getCommandForTool(cliToolId: string): string {
  switch (cliToolId) {
    case 'copilot':
      return 'gh';
    // Issue #990 (Phase C): Antigravity's executable is `agy`, not the tool id.
    case 'antigravity':
      return 'agy';
    // Issue #2253: Command Code ships four bins (`cmd` / `cmdc` / `command-code`
    // / `commandcode`) and Epic #2249 決定 1 picked the unambiguous spelling, so
    // the tool id is not the executable here either. Written as a literal to
    // match the two cases above rather than importing
    // `COMMAND_CODE_COMMAND` from `@/lib/cli-tools/command-code`, which would
    // pull the tmux transport into the scheduler's dependency graph; the unit
    // test imports both and asserts they are the same string, so the copy
    // cannot drift.
    case 'command-code':
      return 'commandcode';
    // Issue #2974: the name only. `executeClaudeCommand` runs the path
    // `resolveOpencodeV2Executable` answers, which also accepts an `opencode`
    // that reports `opencode v2.x`.
    case 'opencode-v2':
      return OPENCODE_V2_BINARY_NAME;
    default:
      return cliToolId;
  }
}

// =============================================================================
// Types
// =============================================================================

/**
 * Options for executeClaudeCommand.
 *
 * Issue #2044: extends {@link OpencodeRunOptions} rather than redeclaring
 * `model`, so the CMATE.md parse result and the executor argument are the same
 * five fields by construction. Every one of them is optional, which is what
 * keeps `job-executor`'s vibe-local `{ model }` literal assignable.
 */
export interface ExecuteCommandOptions extends OpencodeRunOptions {
  /** Execution timeout in milliseconds (default: EXECUTION_TIMEOUT_MS) */
  timeoutMs?: number;
  /**
   * Issue #4115: a role, resolved and prepared by the caller. Schedule passes it
   * (`job-executor`); the daily summary never does, which is the point of it not
   * being resolved in here.
   */
  role?: HeadlessRoleArguments;
}

/** What a role adds to a headless run: paths and names, never the body. */
export interface HeadlessRoleArguments {
  args: readonly string[];
  /** Codex's `-p` precedes `exec`; Copilot's `--agent` follows `gh copilot`. */
  headlessPosition: 'leading' | 'trailing';
  env: Readonly<Record<string, string>>;
}

/** Result of executing a claude -p command */
export interface ExecutionResult {
  /** stdout output (stripped of ANSI codes, truncated to MAX_STORED_OUTPUT_SIZE) */
  output: string;
  /** Process exit code (null if killed by signal) */
  exitCode: number | null;
  /** Execution status */
  status: 'completed' | 'failed' | 'timeout';
  /** Error message if any */
  error?: string;
  /**
   * Issue #2577: a notice that sits *beside* `status` and never replaces it.
   *
   * Set when the CLI reported something `status` cannot say — today only
   * command-code's `tool_hook_blocked`, where a run whose tool calls were all
   * refused still exits 0 with `subtype: "success"`. The same line heads
   * `output`, because `output` is the only field `job-executor` persists;
   * {@link readExecutionLogWarning} reads it back from there.
   */
  warning?: string;
}

// =============================================================================
// Executor
// =============================================================================

/**
 * Truncate output to MAX_STORED_OUTPUT_SIZE bytes.
 * Appends a truncation notice if truncated.
 *
 * @param output - Raw output string
 * @returns Truncated output string
 */
export function truncateOutput(output: string): string {
  if (Buffer.byteLength(output, 'utf-8') <= MAX_STORED_OUTPUT_SIZE) {
    return output;
  }

  // Truncate to MAX_STORED_OUTPUT_SIZE bytes
  const buffer = Buffer.from(output, 'utf-8');
  const truncated = buffer.subarray(0, MAX_STORED_OUTPUT_SIZE).toString('utf-8');
  return truncated + '\n\n--- Output truncated (exceeded 100KB limit) ---';
}

/**
 * Build CLI arguments for non-interactive execution based on CLI tool type.
 *
 * - claude: -p <message> --output-format text --permission-mode <permission>
 * - codex: exec <message> --sandbox <permission>
 * - gemini: -p <message>
 * - vibe-local: [-p <message> -y] or [--model <model> -p <message> -y]
 * - opencode: run --format json [-m <model>] [--agent <a>] [--variant <v>] [-c] [--title <t>] <message>
 * - opencode-v2: run --standalone --format json [--auto] [-m <model>[#<variant>]] [--agent <a>] [-c] [--title <t>] -- <message>
 * - antigravity: -p <message> --dangerously-skip-permissions
 * - command-code: -p <message> --output-format json [--yolo | --permission-mode <permission>] --no-auto-update
 * - others: -p <message> (fallback)
 *
 * @param message - Prompt message
 * @param cliToolId - CLI tool identifier
 * @param permission - Permission mode (claude: --permission-mode, codex: --sandbox)
 * @param options - Additional options (e.g., model for vibe-local)
 * @returns Array of CLI arguments
 */
export function buildCliArgs(message: string, cliToolId: string, permission?: string, options?: ExecuteCommandOptions): string[] {
  const args = buildCliArgsWithoutRole(message, cliToolId, permission, options);
  const role = options?.role;
  if (!role || role.args.length === 0) return args;
  if (role.headlessPosition === 'trailing') return [...args, ...role.args];
  // `gh copilot` is the executable's first word, so the role goes after it.
  return cliToolId === 'copilot' ? [args[0], ...role.args, ...args.slice(1)] : [...role.args, ...args];
}

function buildCliArgsWithoutRole(message: string, cliToolId: string, permission?: string, options?: ExecuteCommandOptions): string[] {
  switch (cliToolId) {
    case 'codex':
      return ['exec', message, '--sandbox', permission ?? 'workspace-write'];
    case 'gemini':
      return ['-p', message];
    case 'vibe-local':
      if (options?.model) {
        return ['--model', options.model, '-p', message, '-y'];
      }
      return ['-p', message, '-y'];
    case 'opencode': {
      // [D2-007] When model is not specified, OpenCode uses opencode.json default model.
      //
      // Issue #1914: the model is passed through **verbatim**. It used to be
      // written as `ollama/${model}`, which had two problems and one excuse:
      //
      //  - `opencode run --help` documents `-m, --model` as taking a value "in
      //    the format of provider/model" (measured on 1.18.21), so the prefix
      //    made every non-Ollama provider unreachable and mangled any value that
      //    already named one into `ollama/anthropic/…`.
      //  - The prefix was a silent transform: nothing downstream could tell the
      //    difference between "the user asked for Ollama" and "the code assumed
      //    it".
      //
      // Issue #2044 adds `--format json` and the four run options the CMATE.md
      // column can now carry.
      //
      // ## Why `--format json` is unconditional
      //
      // `--format default` writes a *formatted* transcript — box drawing, the
      // tool calls, the model banner — and recovering the assistant's answer
      // from it means guessing which decorations to strip, in a layout that is
      // free to change between releases. `--format json` emits one JSON event
      // per line and the answer is a field (measured on 1.18.22; see
      // `docs/design/opencode-server-live-verification.md` §15). Making it a
      // per-caller flag would leave the guessing path alive for whoever forgot
      // to pass it, so there is only the one path and
      // {@link extractOpencodeFinalText} reads it.
      //
      // Order: options first, message last. `opencode run` declares `message`
      // as a variadic positional (`[message..]`), so a message that begins with
      // `-` is still the message and never eats a flag.
      const args = ['run', '--format', 'json'];
      if (options?.model) args.push('-m', options.model);
      if (options?.agent) args.push('--agent', options.agent);
      if (options?.variant) args.push('--variant', options.variant);
      if (options?.continueSession) args.push('-c');
      if (options?.title) args.push('--title', options.title);
      args.push(message);
      return args;
    }
    case 'opencode-v2': {
      // Issue #2974 (Epic #2370 Phase 4). Measured on OpenCode V2 2.0.18 in an
      // isolated `HOME` / `XDG_*` (`tests/fixtures/opencode-v2-schedule-2974/`).
      //
      // ## `--standalone` is unconditional
      //
      // Without it `opencode2 run` connects to the *background service* — a
      // shared `opencode serve --service` recorded in
      // `~/.local/state/opencode/service.json`, starting one when there is
      // none. That service is the operator's (their own TUI talks to it), it is
      // not the schedule's child, and it outlives the run: in the isolated
      // measurement the run spawned a detached `serve --service` (PPID 1) and
      // then failed with "Timed out waiting for the background service to
      // start" (exit 1). `--standalone` runs a private server for this one run;
      // after it no `opencode2` process was left.
      //
      // ## `--format json` is unconditional
      //
      // For v1's reason (see the `opencode` case): the stream is the same NDJSON
      // shape, so {@link extractOpencodeFinalText} reads both.
      //
      // ## `--auto`
      //
      // `auto` is the only Permission value that adds a flag. Without it an
      // `ask` rule is auto-rejected and the run exits 1 (so the schedule is
      // recorded as failed); with it the rule is approved. See
      // OPENCODE_V2_PERMISSIONS for why the flag-less run is the default.
      //
      // ## Options, and `--` before the message
      //
      // `-m`, `--agent`, `-c` and `--title` exist with v1's meaning. There is
      // no `--variant`: `opencode2 run --help` documents `-m` as
      // `provider/model#variant` and `--variant` is "Unrecognized flag" (exit
      // 1), so a variant rides on the model. A variant without a model has
      // nothing to ride on and is not sent. Since Issue #2982 the CMATE.md
      // column carries these options for opencode-v2 too, and the column parser
      // and `cmate-writer` refuse a variant without a model before it gets here
      // (`validateVariantHasModel`); the guard below stays for direct callers.
      //
      // Unlike v1, a message that begins with `-` is read as a flag ("-x reply"
      // printed the usage; "--- list" was "Unrecognized flag"), so the message
      // follows `--`, which v2 accepts.
      const args = ['run', '--standalone', '--format', 'json'];
      if (permission === OPENCODE_V2_AUTO_PERMISSION) args.push('--auto');
      if (options?.model) {
        args.push('-m', options.variant ? `${options.model}#${options.variant}` : options.model);
      }
      if (options?.agent) args.push('--agent', options.agent);
      if (options?.continueSession) args.push('-c');
      if (options?.title) args.push('--title', options.title);
      args.push('--', message);
      return args;
    }
    case 'command-code': {
      // Issue #2253 (Epic #2249 Phase D): `commandcode -p <message>` runs one
      // prompt non-interactively. `--output-format json` is unconditional for
      // the same reason opencode's `--format json` is: the text format writes a
      // rendered answer with no frame around it, while the json format ends in a
      // single `{"type":"result",…}` line carrying `finalText` and `subtype`,
      // which is what {@link extractCommandCodeResult} reads.
      //
      // ## `--yolo` and `--permission-mode` are different axes, and exclusive here
      //
      // `commandcode --help` lists them separately, and the shipped option
      // declaration in `command-code@1.40.1/dist/cli.mjs` is
      // `.addOption(new Be('--permission-mode <mode>', …).choices(['default',
      // 'standard','plan','auto-accept','dont-ask']))` with `--yolo` as a plain
      // boolean alias of `--dangerously-skip-permissions`. So `--yolo` is not a
      // *value* of the mode flag, and sending both would ask the CLI to run
      // under a mode and to bypass modes at once. A scheduled run has nobody to
      // answer a permission dialog, so the default is `--yolo` and an explicit
      // permission replaces it rather than joining it.
      //
      // The whitelist check follows copilot's shape (SEC4-001) rather than
      // codex's `??`: a permission the dropdown could not have produced falls
      // back to the unattended default instead of reaching the CLI, where an
      // unknown `--permission-mode` value is a `.choices()` rejection and the
      // run would fail before the prompt was ever sent.
      //
      // `--yolo` does not override `.commandcode/settings.json`
      // `permissions.deny`; a denied tool call still ends the run with exit 4,
      // which {@link describeCommandCodeExit} names in the failure reason.
      //
      // ## Issue #2454: `yolo` is a Permission *column* value, and the default
      //
      // Every `--permission-mode` value leaves print mode read-only. The 1.53.0
      // bundle injects a `print-permission-gate` mod whenever `--yolo` was not
      // passed, and that mod answers `edit_file` / `write_file` /
      // `shell_command` / `monitor_command` / `kill_shell` with `block: true`;
      // the mode flag never reaches it. A blocked call does not fail the run —
      // it ends exit 0 with `subtype: "success"` — so a schedule that asked for
      // `default` looked successful and changed nothing. (Issue #2577 now
      // records those blocks as a warning beside the status; see
      // {@link readCommandCodeStream}.)
      //
      // So the column now spells `--yolo` as the value `yolo`
      // ({@link COMMAND_CODE_SCHEDULE_PERMISSIONS}, copilot's shape), and the
      // parser fills an empty cell with it. The `else` below used to be the
      // only way to reach `--yolo` and was unreachable from a schedule, because
      // `DEFAULT_PERMISSIONS['command-code']` was `'default'`.
      const args = ['-p', message, '--output-format', 'json'];
      if (permission === COMMAND_CODE_YOLO_PERMISSION) {
        args.push('--yolo');
      } else if (COMMAND_CODE_PERMISSIONS.includes(permission as CommandCodePermission)) {
        args.push('--permission-mode', permission as string);
      } else {
        // Not reachable through the parser (it falls back to `yolo`); this is
        // the direct-call guard.
        args.push('--yolo');
      }
      // Issue #2454: without this, `resolveCliStartupPlan` runs an update check
      // and a background self-update on every scheduled run. Spelled as a
      // literal for the same reason `getCommandForTool` spells `commandcode` as
      // one — importing `COMMAND_CODE_LAUNCH_FLAGS` from
      // `@/lib/cli-tools/command-code` would pull the tmux transport into the
      // scheduler's dependency graph. The unit test imports both and asserts
      // the spelling matches, so the copy cannot drift. `--trust` /
      // `--skip-onboarding` are *not* copied: print mode dispatches before the
      // TUI's trust and onboarding gates, so they have nothing to answer.
      args.push('--no-auto-update');
      return args;
    }
    case 'antigravity':
      // Issue #990 (Phase C): `agy -p <message>` runs a single prompt non-interactively.
      // --dangerously-skip-permissions auto-approves tool use so the process does not
      // hang on a permission prompt (stdin is closed immediately by executeClaudeCommand).
      return ['-p', message, '--dangerously-skip-permissions'];
    case 'copilot': {
      // SEC4-001: COPILOT_PERMISSIONS whitelist validation for direct call path safety.
      // Unlike Codex's ?? (nullish coalescing), we use explicit whitelist check (DR2-003).
      // Falsy values (undefined, empty string) and invalid values all fallback to 'allow-all-tools'.
      const safePerm = COPILOT_PERMISSIONS.includes(permission as CopilotPermission)
        ? permission
        : 'allow-all-tools';
      const args = ['copilot'];
      if (options?.model) {
        args.push('--model', options.model);
      }
      args.push('-p', message, `--${safePerm}`);
      return args;
    }
    case 'claude':
    default:
    {
      const args = ['-p', message, '--output-format', 'text', '--permission-mode', permission ?? 'acceptEdits'];
      // Issue #3360: the interactive launch's restriction, for `claude -p` too
      // (Schedules, daily summary): under UAT isolation the user's own
      // settings.json — whose hooks post to production — is not loaded.
      if (isUatIsolationEnabled()) args.push('--setting-sources', CLAUDE_UAT_SETTING_SOURCES);
      return args;
    }
  }
}

// =============================================================================
// opencode `--format json` extraction (Issue #2044)
// =============================================================================

/**
 * The assistant's answer, pulled out of `opencode run --format json` stdout.
 *
 * ## The measured stream
 *
 * One JSON object per line, no `event:` framing, no wrapping array. Measured on
 * opencode 1.18.22 inside an isolated `HOME`
 * (`docs/design/opencode-server-live-verification.md` §15):
 *
 * ```text
 * {"type":"step_start","sessionID":"ses_…","part":{…,"type":"step-start"}}
 * {"type":"tool_use","sessionID":"ses_…","part":{…,"tool":"read"}}
 * {"type":"text","sessionID":"ses_…","part":{"messageID":"msg_…","type":"text","text":"…"}}
 * {"type":"step_finish","sessionID":"ses_…","part":{…,"tokens":{…},"cost":0.0038181}}
 * ```
 *
 * and, when the run fails (exit 1, **empty stderr**):
 *
 * ```text
 * {"type":"error","sessionID":"ses_…","error":{"name":"UnknownError","data":{…}}}
 * ```
 *
 * ## Why the last *message*, not the last *event*
 *
 * A run that calls a tool produces two assistant messages: the one that decided
 * to call the tool, and the one that answered afterwards. Each carries its own
 * `messageID`, and only the second is the answer. Taking the last `text` event
 * alone would be right today — the measured runs put one text part in the final
 * message — but a message may hold several text parts, and returning the last
 * fragment of an answer while dropping its beginning is a silent truncation that
 * would look exactly like a short reply. So: every `text` part whose
 * `messageID` matches the final one, in arrival order, joined by a blank line.
 * Parts with no `messageID` fall back to "the last one", which is the same
 * answer for a stream that never names its messages.
 *
 * ## Why it never throws and never returns ""
 *
 * A caller that gets `null` keeps the raw stdout, so a stream shape this
 * function does not recognise degrades to "unformatted output" rather than to
 * "the report is empty". Unparseable lines are skipped rather than failing the
 * whole extraction, because `--print-logs` and a plugin's stray `console.log`
 * both land on the same stdout.
 *
 * ## OpenCode V2 (Issue #2974)
 *
 * `opencode2 run --format json` (2.0.18) writes the same frames with the same
 * `part.messageID` / `part.text`, so this reads it unchanged. Only the `error`
 * frame differs — see {@link renderOpencodeErrorFrame}.
 *
 * @param stdout - Raw stdout from `opencode run --format json`
 * @returns The assistant's final text, a one-line rendering of an `error`
 *   frame, or null when the stream carried neither
 */
export function extractOpencodeFinalText(stdout: string): string | null {
  const texts: { messageId: string | null; text: string }[] = [];
  let lastError: string | null = null;

  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;

    let frame: unknown;
    try {
      frame = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof frame !== 'object' || frame === null) continue;

    const record = frame as Record<string, unknown>;
    const part = typeof record.part === 'object' && record.part !== null
      ? (record.part as Record<string, unknown>)
      : null;

    if (record.type === 'text' && part && typeof part.text === 'string') {
      texts.push({
        messageId: typeof part.messageID === 'string' ? part.messageID : null,
        text: part.text,
      });
      continue;
    }

    if (record.type === 'error') {
      lastError = renderOpencodeErrorFrame(record);
    }
  }

  if (texts.length > 0) {
    const finalMessageId = texts[texts.length - 1].messageId;
    const belonging = finalMessageId === null
      ? [texts[texts.length - 1]]
      : texts.filter((entry) => entry.messageId === finalMessageId);
    return belonging.map((entry) => entry.text).join('\n\n');
  }

  return lastError;
}

/**
 * One line describing an `{"type":"error"}` frame.
 *
 * The measured v1 shape is `error: { name, data: { message, ref } }`; OpenCode
 * V2 2.0.18 writes `error: { type, message }` (`{"type":"aborted","message":
 * "Step interrupted"}` after an auto-rejected `ask`, `{"type":"unknown",
 * "message":"Agent not found: …"}`, `{"type":"provider.no-route",…}`). Both are
 * read; v1's fields win when present. Every field is treated as optional
 * because the only thing this layer knows for certain is the `type`. Rendered
 * rather than dropped so a failed opencode run says something in the execution
 * log instead of nothing.
 */
function renderOpencodeErrorFrame(record: Record<string, unknown>): string {
  const error = typeof record.error === 'object' && record.error !== null
    ? (record.error as Record<string, unknown>)
    : {};
  const name = typeof error.name === 'string' ? error.name
    : typeof error.type === 'string' ? error.type
    : 'error';
  const data = typeof error.data === 'object' && error.data !== null
    ? (error.data as Record<string, unknown>)
    : {};
  const message = typeof data.message === 'string' ? data.message
    : typeof error.message === 'string' ? error.message
    : '';
  return message ? `opencode error: ${name}: ${message}` : `opencode error: ${name}`;
}

/**
 * The `error` frame an opencode stream *ends* with, rendered, or null.
 *
 * Issue #2974: the measured OpenCode V2 failures (an auto-rejected `ask`, an
 * unknown agent, an unavailable model) all end the stream in an `error` frame
 * and exit 1. The exit code is what fails the schedule; this is the second
 * half, so a run that ever exits 0 after an `error` frame is not recorded as
 * completed either. "Ends with" rather than "contains": a stream whose last
 * word is the assistant's answer did finish.
 *
 * @param stdout - Raw stdout from `opencode2 run --format json`
 * @returns The rendered error, or null when the last frame is not an error
 */
export function findOpencodeTrailingError(stdout: string): string | null {
  let last: Record<string, unknown> | null = null;
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const frame: unknown = JSON.parse(trimmed);
      if (typeof frame === 'object' && frame !== null) last = frame as Record<string, unknown>;
    } catch {
      continue;
    }
  }
  return last && last.type === 'error' ? renderOpencodeErrorFrame(last) : null;
}

/**
 * The `Reason:` line for a failed OpenCode V2 run, or null.
 *
 * Measured on 2.0.18: an `ask` rule without `--auto` prints
 * `! permission requested: <permission> (<target>); auto-rejecting` on stderr
 * and exits 1. That line is the one that says what to change, so it is named;
 * any other failure is described by its trailing `error` frame.
 */
export function describeOpencodeV2Failure(stdout: string, stderr: string): string | null {
  if (/permission requested: .*auto-rejecting/.test(stripAnsi(stderr))) {
    return 'Reason: opencode-v2 auto-rejected a permission request (an `ask` rule);'
      + ' set the schedule\'s Permission to `auto` to approve it unattended';
  }
  const trailing = findOpencodeTrailingError(stdout);
  return trailing ? `Reason: ${trailing}` : null;
}

// =============================================================================
// command-code `--output-format json` extraction (Issue #2253)
// =============================================================================

/**
 * `PRINT_EXIT_CODE`, read off `command-code@1.40.1/dist/cli.mjs`.
 *
 * The bundle declares it as one object —
 * `{SUCCESS:0, ERROR:1, AUTH_ERROR:3, PERMISSION_DENIED:4, RATE_LIMITED:5,
 * CONNECTION_ERROR:6, SERVER_ERROR:7, MAX_TURNS_REACHED:8, NO_RESPONSE:9,
 * INSUFFICIENT_CREDITS:10, INTERRUPTED:130}` — and `classifyPrintModeError`
 * next to it is what picks between them. Issue #2253 lists six of the eleven;
 * all eleven are recorded here because the point of the map is to turn a bare
 * number in an execution log into a sentence, and a code that falls through
 * produces exactly the log line the map exists to replace.
 *
 * 0 is deliberately absent: success is not a failure reason, and a lookup that
 * answers for it would let a caller render "Reason: success" on a run that
 * worked.
 */
export const COMMAND_CODE_EXIT_REASONS: Readonly<Record<number, string>> = {
  1: 'error',
  3: 'authentication failed',
  4: 'permission denied',
  5: 'rate limited',
  6: 'connection error',
  7: 'server error',
  8: 'max turns reached',
  9: 'no response',
  10: 'insufficient credits',
  130: 'interrupted',
};

/** The `{"type":"result",…}` line that closes a `--output-format json` run. */
export interface CommandCodeResult {
  /**
   * `success` | `error` | `max_turns` on the measured CLI, but typed as a
   * string: this value is read off a third-party process, and narrowing it to a
   * union here would mean either dropping an unrecognised subtype (silently
   * turning a failure into "no result line") or asserting a shape the process
   * never promised.
   */
  subtype: string;
  /** The assistant's answer. Empty on `max_turns` and on `error`. */
  finalText: string;
  /** The `error` field the CLI adds on `subtype: "error"` (its stderr line). */
  error?: string;
}

/**
 * The result line of `commandcode -p … --output-format json`, or null.
 *
 * ## The measured stream
 *
 * One JSON object per line. Every line but the last is `{"type":"event",…}`;
 * the last is the result. Measured on command-code 1.40.1 (fixtures under
 * `tests/fixtures/command-code/headless/`):
 *
 * ```text
 * {"type":"event","event":{"type":"run_start","sessionId":"…"}}
 * {"type":"event","event":{"type":"text_delta","delta":"OK"}}
 * {"type":"event","event":{"type":"run_end","result":{"finalText":"OK",…}}}
 * {"type":"result","subtype":"success","sessionId":"…","stopReason":"end_turn",
 *  "usage":{…},"durationMs":1957,"finalText":"OK"}
 * ```
 *
 * ## Why the last result line rather than `run_end`
 *
 * `run_end` carries a `result.finalText` too, and on a successful run they
 * agree. But `buildPrintResultLine` in the bundle emits the result line on the
 * failure path as well, where no `run_end` was ever produced: an empty query
 * answers with exactly one line,
 * `{"type":"result","subtype":"error",…,"finalText":"","error":"Error: No query
 * provided. …"}`, and nothing else. Reading `run_end` would see nothing there.
 *
 * ## Why it never throws and never invents a result
 *
 * Null means "this stdout carried no result line", which the caller renders as
 * raw output rather than as an empty answer — the state a run that dies before
 * `runPrintMode` is actually in (`--model <unknown>` exits 1 with **empty
 * stdout** and the message only on stderr). Unparseable lines are skipped for
 * the reason the opencode reader skips them: a stray `console.log` from a mod
 * lands on the same stdout as the stream.
 *
 * @param stdout - Raw stdout from `commandcode -p … --output-format json`
 * @returns The decoded result line, or null when stdout carried none
 */
export function extractCommandCodeResult(stdout: string): CommandCodeResult | null {
  return readCommandCodeStream(stdout).result;
}

/**
 * One `tool_hook_blocked` event: a mod's `beforeToolCall` answered
 * `block: true`, so the tool never ran (Issue #2577).
 */
export interface CommandCodeBlockedToolCall {
  /** `toolCallId` off the event, or null when the event carried none. */
  toolCallId: string | null;
  /** `toolName` off the event (`write_file`, `shell_command`, …). */
  toolName: string;
  /** `hookOutput`: the refusal text, which is also what the model was shown. */
  hookOutput: string;
}

/** What the executor reads off one `--output-format json` stream. */
export interface CommandCodeStream {
  /** The closing result line, as {@link extractCommandCodeResult} returns it. */
  result: CommandCodeResult | null;
  /** Every `tool_hook_blocked` event, in stream order. */
  blockedToolCalls: CommandCodeBlockedToolCall[];
  /** How many `tool_running` events the stream carried — calls that did start. */
  startedToolCalls: number;
}

/**
 * The result line *and* the blocked tool calls of one command-code stream.
 *
 * ## Why the blocks are read here, before the result line wins
 *
 * Issue #2577: `commandcode -p` without `--yolo` gets the `print-permission-gate`
 * mod, which blocks `edit_file` / `write_file` / `shell_command` /
 * `monitor_command` / `kill_shell`. A blocked call does not fail the run — it
 * ends exit 0 with `subtype: "success"` — and the only trace of the refusal is
 * an event in the middle of the stream. Keeping just the result line threw that
 * event away, so a run whose every write was refused was stored as the model's
 * `finalText`, which need not mention the refusal at all.
 *
 * The measured event (1.53.1, fixtures under
 * `tests/unit/session/fixtures/command-code-tool-hook-blocked-2577/`) is
 *
 * ```text
 * {"type":"event","event":{"type":"tool_hook_blocked","toolCallId":"call_…",
 *  "toolName":"write_file","hookOutput":"Error: Tool \"write_file\" requires permissions. …"}}
 * ```
 *
 * and `executeOne` returns straight after emitting it, so a blocked call has no
 * `tool_running` / `tool_completed`. That is why the blocks are counted off this
 * event and not inferred from tool results or from `finalText`.
 *
 * Every block is kept, whichever mod raised it: the gate's five tools are the
 * case that prompted this, but a call a user's own hook refused is equally a
 * call that did not happen.
 *
 * @param stdout - Raw stdout from `commandcode -p … --output-format json`
 * @returns The decoded stream; never throws
 */
export function readCommandCodeStream(stdout: string): CommandCodeStream {
  let result: CommandCodeResult | null = null;
  const blockedToolCalls: CommandCodeBlockedToolCall[] = [];
  let startedToolCalls = 0;

  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;

    let frame: unknown;
    try {
      frame = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof frame !== 'object' || frame === null) continue;

    const record = frame as Record<string, unknown>;

    if (record.type === 'result') {
      if (typeof record.subtype !== 'string') continue;
      result = {
        subtype: record.subtype,
        finalText: typeof record.finalText === 'string' ? record.finalText : '',
        ...(typeof record.error === 'string' ? { error: record.error } : {}),
      };
      continue;
    }

    if (record.type !== 'event') continue;
    if (typeof record.event !== 'object' || record.event === null) continue;
    const event = record.event as Record<string, unknown>;

    if (event.type === 'tool_running') {
      startedToolCalls += 1;
      continue;
    }

    if (event.type === 'tool_hook_blocked') {
      blockedToolCalls.push({
        toolCallId: typeof event.toolCallId === 'string' ? event.toolCallId : null,
        // A block with no name is still a block; counting it matters more than
        // naming it.
        toolName: typeof event.toolName === 'string' && event.toolName !== ''
          ? event.toolName
          : '(unnamed tool)',
        hookOutput: typeof event.hookOutput === 'string' ? event.hookOutput : '',
      });
    }
  }

  return { result, blockedToolCalls, startedToolCalls };
}

/**
 * How a stored execution-log result starts when the run had blocked tool calls.
 *
 * The list API matches this against the head of `execution_logs.result` without
 * reading the rest of the column, which is why the warning is always the first
 * line of the output rather than wherever it would read best.
 */
export const COMMAND_CODE_BLOCKED_WARNING_PREFIX = 'Warning: command-code blocked ';

/**
 * How many characters of `execution_logs.result` the list API reads to recover
 * the warning line. The summary line is bounded well below this (tool names are
 * capped in count and length), so the line is never cut by the read.
 */
export const EXECUTION_LOG_WARNING_HEAD_LENGTH = 1024;

const MAX_WARNING_TOOL_NAMES = 5;
const MAX_WARNING_TOOL_NAME_LENGTH = 80;
const MAX_WARNING_DETAIL_LINES = 5;
const MAX_WARNING_HOOK_OUTPUT_LENGTH = 300;

/** The summary line's exact shape, so an answer that merely quotes the prefix is not read as one. */
const BLOCKED_WARNING_LINE = /^Warning: command-code blocked \d+ tool call\(s\) \(tool_hook_blocked\): /;

/** Text from the stream, flattened to one bounded line. */
function toWarningField(text: string, maxLength: number): string {
  const flattened = stripAnsi(text).replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim();
  return flattened.length > maxLength ? `${flattened.slice(0, maxLength)}…` : flattened;
}

/**
 * The warning block for a stream that carried blocked tool calls, or null.
 *
 * The first line is the summary — how many calls were blocked, which tools, and
 * how many tool calls did run — and is what the execution-log list shows. The
 * lines after it carry each distinct `hookOutput`, so the detail view says *why*
 * without the operator digging through the event dump that is no longer stored.
 *
 * It does not judge whether the run produced anything. "Were calls blocked" and
 * "how did the CLI exit" are recorded as two facts; whether a report was written
 * or a mail went out is not something this layer can see (Issue #2577 対応内容 3).
 *
 * @param stream - A decoded stream from {@link readCommandCodeStream}
 * @returns `[summary, ...details]`, or null when nothing was blocked
 */
export function describeCommandCodeBlockedToolCalls(stream: CommandCodeStream): string[] | null {
  const { blockedToolCalls, startedToolCalls } = stream;
  if (blockedToolCalls.length === 0) return null;

  const countsByTool = new Map<string, number>();
  const detailLines = new Map<string, string>();
  for (const call of blockedToolCalls) {
    const toolName = toWarningField(call.toolName, MAX_WARNING_TOOL_NAME_LENGTH);
    countsByTool.set(toolName, (countsByTool.get(toolName) ?? 0) + 1);

    const hookOutput = toWarningField(call.hookOutput, MAX_WARNING_HOOK_OUTPUT_LENGTH)
      || '(no hook output)';
    const key = JSON.stringify([toolName, hookOutput]);
    if (!detailLines.has(key)) detailLines.set(key, `Blocked ${toolName}: ${hookOutput}`);
  }

  const tools = [...countsByTool]
    .slice(0, MAX_WARNING_TOOL_NAMES)
    .map(([toolName, count]) => `${toolName} (${count})`);
  if (countsByTool.size > MAX_WARNING_TOOL_NAMES) {
    tools.push(`+${countsByTool.size - MAX_WARNING_TOOL_NAMES} more`);
  }

  const summary = `${COMMAND_CODE_BLOCKED_WARNING_PREFIX}${blockedToolCalls.length} tool call(s)`
    + ` (tool_hook_blocked): ${tools.join(', ')}; ${startedToolCalls} tool call(s) ran`;

  const details = [...detailLines.values()].slice(0, MAX_WARNING_DETAIL_LINES);
  if (detailLines.size > MAX_WARNING_DETAIL_LINES) {
    details.push(`Blocked: +${detailLines.size - MAX_WARNING_DETAIL_LINES} more distinct reason(s)`);
  }

  return [summary, ...details];
}

/**
 * The blocked-tool-call warning at the head of a stored execution-log result,
 * or null.
 *
 * Only the first line is considered, and only in the exact summary shape
 * {@link describeCommandCodeBlockedToolCalls} writes, so an answer that happens
 * to contain the words further down — or a row written before Issue #2577 — is
 * not flagged.
 *
 * @param result - `execution_logs.result`, or any prefix of it at least
 *   {@link EXECUTION_LOG_WARNING_HEAD_LENGTH} characters long
 * @returns The summary line, or null
 */
export function readExecutionLogWarning(result: string | null | undefined): string | null {
  if (typeof result !== 'string') return null;
  const newline = result.indexOf('\n');
  const firstLine = newline === -1 ? result : result.slice(0, newline);
  return BLOCKED_WARNING_LINE.test(firstLine) ? firstLine : null;
}

/**
 * One line naming why a Command Code run failed, or null when it did not.
 *
 * Both halves are load-bearing, because the CLI can disagree with itself. A run
 * whose answer is blank exits `NO_RESPONSE` (9) while `buildPrintResultLine`
 * still stamps `subtype: "success"` — the subtype is derived from `stopReason`
 * and the exit code from `classifyPrintOutcome`, and only the pair says what
 * happened. So a non-zero exit is a failure whatever the subtype says, and a
 * subtype other than `success` is a failure whatever the exit code says.
 *
 * @param exitCode - Process exit code (null when killed by a signal)
 * @param result - Decoded result line, when stdout carried one
 * @returns A `Reason: …` sentence, or null when the run succeeded
 */
export function describeCommandCodeFailure(
  exitCode: number | null,
  result: CommandCodeResult | null
): string | null {
  const failedByCode = exitCode !== null && exitCode !== 0;
  const failedBySubtype = result !== null && result.subtype !== 'success';
  if (!failedByCode && !failedBySubtype) return null;

  const parts: string[] = [];
  if (exitCode !== null && exitCode !== 0) {
    const reason = COMMAND_CODE_EXIT_REASONS[exitCode];
    parts.push(reason ? `exit ${exitCode} (${reason})` : `exit ${exitCode}`);
  }
  if (result) {
    parts.push(`subtype=${result.subtype}`);
    if (result.error) parts.push(result.error);
  }
  return `Reason: command-code ${parts.join(' / ')}`;
}

/**
 * Execute a CLI command in a worktree directory.
 *
 * @param message - Prompt message to send
 * @param cwd - Working directory (worktree path from DB)
 * @param cliToolId - CLI tool to use (default: 'claude')
 * @param permission - Permission mode (claude: --permission-mode, codex: --sandbox)
 * @param options - Additional options (e.g., model for vibe-local)
 * @returns Execution result with output and status
 */
/**
 * Why a headless run of `cliToolId` may not happen under `CM_UAT_ISOLATION=1`,
 * or null when it may (Issue #3360).
 *
 * `codex exec` and `agy -p` read the user's shared hook config —
 * `$CODEX_HOME/hooks.json` and `~/.gemini/config/hooks.json`, the trusted files
 * the production server wrote — whatever this process passes. A headless run is
 * started with none of the correlation keys or receiver URLs an interactive
 * launch puts in its environment, so those hooks fall back to the relay's
 * default port, which is the production server's. There is no per-run way to turn
 * them off or point them elsewhere, so in isolation the run is refused rather
 * than allowed to reach production. claude's `-p` is not here: it gets
 * `--setting-sources project,local` in {@link buildCliArgs}.
 */
export function uatIsolationHeadlessRefusal(cliToolId: string): string | null {
  if (!isUatIsolationEnabled()) return null;
  const shared = UAT_ISOLATION_SHARED_HOOK_FILES[cliToolId];
  if (!shared) return null;
  return new UatIsolationLaunchRefusedError(
    `a headless ${cliToolId} run`,
    `it reads the shared ${shared} and its hooks post to the relay's default port (the production server); see docs/user-guide/uat-isolation.md`,
    'Headless codex / antigravity runs (Schedules, daily summary) cannot be isolated; skip those scenarios in a UAT.'
  ).message;
}

/** Tools whose headless run reads a hook config shared with production (Issue #3360). */
const UAT_ISOLATION_SHARED_HOOK_FILES: Readonly<Record<string, string>> = {
  codex: '$CODEX_HOME/hooks.json',
  antigravity: '~/.gemini/config/hooks.json',
};

export async function executeClaudeCommand(
  message: string,
  cwd: string,
  cliToolId: string = 'claude',
  permission?: string,
  options?: ExecuteCommandOptions
): Promise<ExecutionResult> {
  // Validate cliToolId against whitelist [SEC-001]
  if (!ALLOWED_CLI_TOOLS.has(cliToolId)) {
    return {
      output: '',
      exitCode: null,
      status: 'failed',
      error: `Invalid CLI tool: ${cliToolId}`,
    };
  }

  // Issue #3360: refused under UAT isolation before anything is spawned.
  const refusal = uatIsolationHeadlessRefusal(cliToolId);
  if (refusal) {
    return { output: refusal, exitCode: null, status: 'failed', error: refusal };
  }

  // Validate message length
  const truncatedMessage = message.length > MAX_MESSAGE_LENGTH
    ? message.substring(0, MAX_MESSAGE_LENGTH)
    : message;

  const args = buildCliArgs(truncatedMessage, cliToolId, permission, options);

  // Issue #2974: OpenCode V2 runs the binary `resolveOpencodeV2Executable`
  // answers for (`opencode2`, or an `opencode` that reports v2) — the same
  // resolution the interactive launch uses, so a v1 `opencode` is never handed
  // v2's flags.
  let command = getCommandForTool(cliToolId);
  if (cliToolId === 'opencode-v2') {
    const resolution = await resolveOpencodeV2Executable();
    if (!resolution.executable) {
      const error = 'OpenCode V2 not found: no `opencode2` (or `opencode` reporting v2) on PATH';
      return { output: error, exitCode: null, status: 'failed', error };
    }
    command = resolution.executable.path;
  }

  // Issue #2979: `execFile`'s `cwd` does not touch `PWD`, so the child inherits
  // the server's (the main checkout it was started from). OpenCode V2 takes its
  // project directory from `PWD`, not `process.cwd()`: measured on 2.0.18 in a
  // throwaway repo + `git worktree`, the write landed wherever `PWD` pointed
  // (cwd=worktree / PWD=main → main; cwd=main / PWD=worktree → worktree;
  // PWD unset → cwd), for a plain repo and a worktree alike, and the
  // `opencode.json` read was the one under `PWD`. `opencode2 run` has no `--dir`
  // (v1 has), so the child's `PWD` is set to `cwd`. Other tools keep the
  // environment they had.
  const baseEnv = cliToolId === 'opencode-v2'
    ? { ...sanitizeEnvForChildProcess(), PWD: cwd }
    : sanitizeEnvForChildProcess();
  // Issue #4115: composed by the caller from this same sanitized environment.
  // Issue #4436 (design §5-6): every run started here is a Schedule or the daily
  // summary, so the child is told so (`CM_RUN_ORIGIN=schedule`) — a `commandmate
  // send` made from inside it is then judged as unattended. Written last, so
  // neither the server's own value (already stripped by the sanitizer) nor a
  // role's env can stand in for it.
  const env = {
    ...(options?.role ? { ...baseEnv, ...options.role.env } : baseEnv),
    [RUN_ORIGIN_ENV]: 'schedule',
  };

  return new Promise<ExecutionResult>((resolve) => {
    // Issue #4698: the execFile itself (and the stdin close) is execToolProcess's, shared
    // with the CLI's headless agy run; the argv and the handling below stay here.
    const child = execToolProcess(
      command,
      args,
      {
        cwd,
        env,
        maxBuffer: MAX_OUTPUT_SIZE,
        timeoutMs: options?.timeoutMs ?? EXECUTION_TIMEOUT_MS,
      },
      (error, stdout, stderr) => {
        if (error) {
          // Issue #719: 診断情報（Error / Code / Signal / Reason）を必ず出力先頭に残し、
          // exitCode は数値の場合のみ保存（文字列コードは null とする）。
          const errCode = (error as NodeJS.ErrnoException).code;
          const isMaxBuffer = errCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          // maxBuffer 超過は時間切れではなく「出力過多」なので timeout 扱いにしない。
          const isTimeout = error.killed || errCode === 'ETIMEDOUT';

          // Issue #2253: command-code writes its whole NDJSON stream *and* a
          // final result line before exiting non-zero — a max-turns run ends at
          // exit 8 with a complete `{"type":"result","subtype":"max_turns",…}`
          // line — so the answer and the CLI's own reason are on stdout even
          // here. Decoding them turns a log that said "Error: Command failed"
          // over a 4KB event dump into the reason plus the text.
          //
          // Issue #2577: the same stream says which tool calls were blocked. A
          // failed or timed-out run stays failed or timed out — the warning is
          // recorded next to that verdict, never instead of it — and it goes
          // first because the list API only reads the head of the stored result.
          const commandCodeStream = cliToolId === 'command-code'
            ? readCommandCodeStream(stdout || '')
            : null;
          const commandCodeResult = commandCodeStream ? commandCodeStream.result : null;
          const blockedWarning = commandCodeStream
            ? describeCommandCodeBlockedToolCalls(commandCodeStream)
            : null;
          const exitCodeNumber = typeof errCode === 'number' ? errCode : null;
          const isOpencodeV2 = cliToolId === 'opencode-v2';

          const errorSummary = [
            ...(blockedWarning ?? []),
            `Error: ${error.message}`,
            `Code: ${errCode ?? 'unknown'}`,
            `Signal: ${error.signal ?? 'none'}`,
            isMaxBuffer ? 'Reason: stdout exceeded execFile maxBuffer (output_limit)' : null,
            cliToolId === 'command-code'
              ? describeCommandCodeFailure(exitCodeNumber, commandCodeResult)
              : null,
            isOpencodeV2 ? describeOpencodeV2Failure(stdout || '', stderr || '') : null,
          ]
            .filter((line): line is string => line !== null)
            .join('\n');

          // `?? stdout` on purpose, matching the success path: a run that died
          // before it could write a result line (an unknown `--model` exits 1
          // with empty stdout and the message on stderr) reports what it did
          // write rather than an empty body.
          //
          // Issue #2974: OpenCode V2 likewise decodes its NDJSON, so the body is
          // the answer (or the rendered `error` frame), not the event dump.
          const decodedStdout = commandCodeResult
            ? commandCodeResult.finalText
            : isOpencodeV2
              ? extractOpencodeFinalText(stdout || '') ?? (stdout || '')
              : (stdout || '');

          const rawOutput = stripAnsi(
            [
              errorSummary,
              decodedStdout ? `\n--- stdout ---\n${decodedStdout}` : '',
              stderr ? `\n--- stderr ---\n${stderr}` : '',
            ].join('\n')
          );
          const output = truncateOutput(rawOutput);

          resolve({
            output,
            exitCode: exitCodeNumber,
            status: isTimeout ? 'timeout' : 'failed',
            error: error.message,
            ...(blockedWarning ? { warning: blockedWarning[0] } : {}),
          });
          return;
        }

        // Issue #2044: opencode speaks NDJSON now (`--format json`), so the
        // stored output is the assistant's answer rather than the event log.
        // `?? stdout` on purpose: an unrecognised stream is reported verbatim,
        // never swallowed.
        //
        // Issue #2253: command-code is the same deal one flag over
        // (`--output-format json`), except that its stream also carries the
        // CLI's own verdict. `classifyPrintOutcome` in the bundle can exit 0
        // only on `subtype: "success"`, so this branch is the success case in
        // practice — but the subtype is read rather than assumed, because
        // "the process exited 0" and "the agent answered" are two facts and
        // this layer is the only one that can still see the second.
        //
        // Issue #2577: and exit 0 with `subtype: "success"` is also what a run
        // whose every write was refused by `print-permission-gate` looks like.
        // Failing it would also fail the run that was refused once and got its
        // work done another way, so the status stays the CLI's verdict and the
        // blocks are recorded beside it: a warning line at the head of the
        // output (where the list API finds it) and `warning` on the result.
        if (cliToolId === 'command-code') {
          const stream = readCommandCodeStream(stdout || '');
          const failure = describeCommandCodeFailure(0, stream.result);
          const blockedWarning = describeCommandCodeBlockedToolCalls(stream);
          const body = stream.result ? stream.result.finalText : (stdout || '');
          const head = [...(blockedWarning ?? []), ...(failure ? [failure] : [])];
          resolve({
            output: truncateOutput(stripAnsi([...head, body].join('\n'))),
            exitCode: 0,
            status: failure ? 'failed' : 'completed',
            ...(failure ? { error: failure } : {}),
            ...(blockedWarning ? { warning: blockedWarning[0] } : {}),
          });
          return;
        }

        // Issue #2974: exit 0 is not the whole verdict for OpenCode V2 — a
        // stream that ends in an `error` frame did not finish, whatever the
        // exit code says (see findOpencodeTrailingError).
        if (cliToolId === 'opencode-v2') {
          const trailingError = findOpencodeTrailingError(stdout || '');
          const body = extractOpencodeFinalText(stdout || '') ?? (stdout || '');
          const head = trailingError ? [`Reason: ${trailingError}`] : [];
          resolve({
            output: truncateOutput(stripAnsi([...head, body].join('\n'))),
            exitCode: 0,
            status: trailingError ? 'failed' : 'completed',
            ...(trailingError ? { error: trailingError } : {}),
          });
          return;
        }

        const decoded = cliToolId === 'opencode'
          ? extractOpencodeFinalText(stdout || '') ?? stdout ?? ''
          : stdout || '';
        const rawOutput = stripAnsi(decoded);
        const output = truncateOutput(rawOutput);

        resolve({
          output,
          exitCode: 0,
          status: 'completed',
        });
      }
    );

    // Return the child process PID for tracking
    if (child.pid) {
      // Store PID in global active processes for cleanup on shutdown
      const activeProcesses = getActiveProcesses();
      activeProcesses.set(child.pid, child);

      child.on('exit', () => {
        activeProcesses.delete(child.pid!);
      });
    }
  });
}

// =============================================================================
// Process Tracking (globalThis for hot reload persistence)
// =============================================================================

declare global {
  // eslint-disable-next-line no-var
  var __scheduleActiveProcesses: Map<number, import('child_process').ChildProcess> | undefined;
}

/**
 * Get the global active processes map.
 * Uses globalThis for hot reload persistence.
 */
export function getActiveProcesses(): Map<number, import('child_process').ChildProcess> {
  return getOrInitGlobal('__scheduleActiveProcesses', () => new Map());
}
