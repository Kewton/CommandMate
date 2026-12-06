/**
 * POST /api/worktrees/:id/send — the request body's validation and the
 * destination it resolves to (Issue #4055: split out of `handleSend`).
 */

import { NextResponse } from 'next/server';
import type Database from 'better-sqlite3';
import {
  resolveSessionTargetStrict,
  type SessionTarget,
} from '@/lib/session/resolve-session-target';
import { sessionTargetConflictResponse } from '@/lib/session/session-target-conflict-response';
import { respondAgentFor } from '@/lib/session/respond-target';
import { CLI_TOOL_IDS, isValidInstanceId, type CLIToolType } from '@/lib/cli-tools/types';
import { BOUNDARY_TOOLS, isSlashCommandBody } from '@/lib/session/session-boundary';
import type { SendRoleRequest } from './send-role';
import { isAskId } from '@/lib/ask/envelope';
import type { SendOrigin } from '@/lib/tool-policy/policy';
import { readBodyOrigin } from './send-tool-policy';
import { readTaskTarget } from './task-target';
import { ASK_PROTOCOL_VERSION } from '@/types/ask-correlation';
import { readOperationKeyField } from '@/lib/session/send-operation-route';
import { validateOpencodeV2ModelName } from '@/lib/cli-tools/opencode-v2-model';
import { OPENCODE_V2_CLI_TOOL_ID } from '@/lib/hooks/sources/opencode-v2/tool-id';
import type { SendOperationKey } from '@/types/send-operation-key';
import {
  validateCopilotModelName,
  validateAntigravityModelName,
  validateClaudeModelName,
} from '@/lib/cmate-cli-tool-parser';

/** Supported CLI tool IDs - derived from CLI_TOOL_IDS (Issue #368: DRY) */
const VALID_CLI_TOOL_IDS: readonly CLIToolType[] = CLI_TOOL_IDS;

// Issue #2491: the route's own `DEFAULT_CLI_TOOL = 'claude'` is gone. The tail
// of the chain it spelled (`worktree.cliToolId || 'claude'`) is
// `resolveSessionTarget`'s worktree-default / fallback stages, and design §4 D5
// 決定 4 says that literal may be written in exactly one module.

export interface SendMessageRequest extends SendRoleRequest {
  content: string;
  cliToolId?: CLIToolType;  // Optional: override the worktree's default CLI tool
  instanceId?: string;  // Issue #868: agent instance ID (defaults to primary === cliToolId)
  imagePath?: string;  // Issue #474: relative path within .commandmate/attachments/
  model?: string;  // Issue #576/#989/#2771: AI model name for Copilot, Antigravity or Claude agent
  /**
   * Issue #1737: send even if only the agent's structured events report an open
   * dialog. The escape hatch for a hook-reported dialog nothing ever released —
   * a prompt the terminal scraper can see is still refused, because that one is
   * on screen and answerable.
   */
  ignoreStructuredPromptGuard?: boolean;
  /**
   * Issue #3957: the bound relay this send asks the question of. Reserved
   * before any side effect; a wrong id or destination is 400, a closed,
   * expired or already reserved relay 409, and neither types anything.
   */
  relayId?: string;
  /**
   * Issue #4274: this one send's session brief. `skip` (`send --no-brief`, the
   * screen's "don't read"): not this send, the boundary stays for the next one and
   * no setting changes. `force` (`send --with-brief`): this send carries it, even
   * with no boundary detected. Omitted, the first send after a boundary carries it
   * once. Anything else is 400 with nothing recorded.
   *
   * Issue #4227 (S-B, design §3.2): `decline` (the screen's G-3 "don't read") uses up the
   * boundary named by `briefBoundary` as `skipped(declined)` once the body went in.
   */
  brief?: 'skip' | 'force' | 'decline';
  /**
   * Issue #4227 (S-B): with no `brief` (`auto`) only. `full` asks the whole brief (C's per-entry
   * cap lifted, S-F); `short` (or absent) is as before. `full` needs `briefBoundary`.
   */
  briefDetail?: 'short' | 'full';
  /**
   * Issue #4227 (S-B): the boundary id the screen's preview showed. A `full` / `decline` send
   * acts on it only while it is the instance's current `pending` row; otherwise 409
   * `boundary_changed` and nothing is typed.
   */
  briefBoundary?: string;
  /**
   * Issue #4344: a synchronous `commandmate ask`'s correlation id. On a tool the
   * server attributes asks for (`ASK_ATTRIBUTION_TOOLS`) and a body that is not a
   * command, the id is reserved before anything is typed and the typed text carries
   * its envelope; otherwise the send is exactly as it is without the field, and the
   * answer's `ask` says why (`unavailable`). Anything but `{ id: <uuid>, protocol: 1 }`
   * is 400 with nothing recorded.
   */
  ask?: { id: string; protocol: number };
  /**
   * Issue #4437: who started this send, as the CLI reads it from its own
   * environment (`terminal` / `session` / `agent` / `schedule` / `unknown`).
   * Absent (the web UI, an older CLI) is `legacy`; any other string is
   * `unknown`; a non-string is 400 with nothing recorded. Not verified: it
   * only decides the tool policy (`send-tool-policy`).
   */
  origin?: unknown;
  /** Issue #4437: what the CLI read its `origin` from; logged with a refusal only (cut at 128). */
  originEvidence?: unknown;
  /**
   * Issue #4449: the task (`send --contract`) this message is for. The send goes to the
   * target the task recorded when it was judged and created (`task-target`), never to a
   * default resolved again; a body naming another target is 400 `task_target_mismatch`.
   */
  taskId?: unknown;
  /**
   * Issue #4673: this send operation's key (`types/send-operation-key`, `/^[A-Za-z0-9_-]{16,128}$/`).
   * The same key again in the same worktree is not typed again: it is answered with the first
   * one's answer (`replayed: true`), and another body under it is 409
   * `SEND_OPERATION_KEY_CONFLICT` (`lib/session/send-operation-keys`). Absent, the send is as
   * before. Anything but a key of that shape is 400 with nothing recorded.
   */
  operationKey?: unknown;
}

/** Issue #4673: the 400 for a malformed `operationKey` (Issue #4684: shared with the key routes). */
export { OPERATION_KEY_FIELD_INVALID } from '@/lib/session/send-operation-route';

/** Issue #4344: the 400 for a malformed `ask`. */
export const ASK_FIELD_INVALID = 'ask must be { id: <uuid>, protocol: 1 }';

/**
 * What a claude `--model` takes (Issue #4473): an alias or a full id. Said in the 400s about the
 * value, so a caller can tell "this value is wrong" from "a running session cannot take one".
 */
export const CLAUDE_MODEL_EXAMPLES = 'Accepted values: an alias such as opus or sonnet, or a full model id such as claude-opus-4-1.';

/**
 * Issue #4473: the `code` of every 400 that refuses `--model` (the tool, the value, a running
 * session). Spelled out in `src/cli/commands/send.ts` too — the CLI does not load route code —
 * and pinned to this string by `tests/unit/cli/commands/cli-small-fixes-4473.test.ts`.
 */
export const MODEL_REFUSED_CODE = 'model_refused';

/** Issue #4344: whether the body's `ask` is well formed (absent is). */
export function isValidAskField(ask: unknown): boolean {
  if (ask === undefined) return true;
  if (typeof ask !== 'object' || ask === null || Array.isArray(ask)) return false;
  const { id, protocol } = ask as Record<string, unknown>;
  return isAskId(id) && protocol === ASK_PROTOCOL_VERSION;
}

/** Issue #4227: the longest boundary id accepted (ids are UUIDs). */
const BRIEF_BOUNDARY_MAX_CHARS = 128;

/**
 * Issue #4227 (S-B): the brief fields' 400, or null. `briefDetail` only with `auto`;
 * `full` and `decline` name the boundary they were chosen for.
 */
export function validateBriefChoice(body: Pick<SendMessageRequest, 'brief' | 'briefDetail' | 'briefBoundary'>): string | null {
  if (body.brief !== undefined && body.brief !== 'skip' && body.brief !== 'force' && body.brief !== 'decline') {
    // The words #4274 answered (its test pins them): `decline` is the screen's, not the CLI's.
    return "brief must be 'skip' or 'force'";
  }
  if (body.briefDetail !== undefined) {
    if (body.briefDetail !== 'short' && body.briefDetail !== 'full') return "briefDetail must be 'short' or 'full'";
    if (body.brief !== undefined) return 'briefDetail is only for a send without brief';
  }
  if (body.briefBoundary !== undefined) {
    if (typeof body.briefBoundary !== 'string' || body.briefBoundary === '' || body.briefBoundary.length > BRIEF_BOUNDARY_MAX_CHARS) {
      return 'briefBoundary must be a boundary id';
    }
    if (body.brief === 'skip' || body.brief === 'force') return "briefBoundary is not for brief 'skip' or 'force'";
  }
  if ((body.brief === 'decline' || body.briefDetail === 'full') && body.briefBoundary === undefined) {
    return "brief 'decline' and briefDetail 'full' need briefBoundary";
  }
  return null;
}

/** Issue #4227 (pr3f): a choice made for one boundary — `decline`, or `full`. */
function isStrictBriefChoice(body: Pick<SendMessageRequest, 'brief' | 'briefDetail'>): boolean {
  return body.brief === 'decline' || (body.brief === undefined && body.briefDetail === 'full');
}

/**
 * Issue #4227 (pr3f, PM decision 5 — narrowed, not handled): the combinations the screen never sends
 * (design §3.2.1: no choice for a command, nor for a tool without session boundaries) are refused
 * here, before anything is resolved or written. The service stops them too (`slash_command`,
 * `unsupported`); this answers them as the caller's mistake (400), with fixed words.
 */
export const STRICT_BRIEF_NOT_FOR_COMMAND = "brief 'decline' and briefDetail 'full' are not for a slash command";
export const STRICT_BRIEF_NOT_FOR_TOOL = "brief 'decline' and briefDetail 'full' are only for a tool with session boundaries";

/**
 * One step of the send handler (Issue #4055): its value, or the answer the
 * handler returns as is. `response` may be a promise — an answer the step
 * did not await is handed back unawaited, as the handler used to return it.
 */
export type SendStep<T> =
  | { ok: true; value: T }
  | { ok: false; response: NextResponse | Promise<NextResponse> };

/** What {@link validateSendRequest} accepted and resolved (Issue #4055). */
export interface ValidatedSendRequest {
  trimmedContent: string;
  /** `body.cliToolId`, validated; undefined when the request named no tool. */
  requestedCliToolId: CLIToolType | undefined;
  /** `body.instanceId`, validated; undefined when the request named none. */
  instanceId: string | undefined;
  target: SessionTarget;
  /** Issue #4437: `body.origin` read (`legacy` when absent). */
  origin: SendOrigin;
  /** Issue #4673: `body.operationKey`, validated; undefined when the request named none. */
  operationKey: SendOperationKey | undefined;
}

/**
 * Validate the body and resolve its destination, in the handler's order:
 * content, CLI tool, instance, the strict resolution, the model.
 *
 * Keys the body does not know are not refused (an older server ignores
 * `origin` / `originEvidence` the same way, Issue #4437).
 */
export function validateSendRequest(
  db: Database.Database,
  id: string,
  body: SendMessageRequest,
): SendStep<ValidatedSendRequest> {
  const trimmedContent = typeof body.content === 'string' ? body.content.trim() : '';

  // Validate content
  if (trimmedContent === '') {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Message content is required and must be a non-empty string' },
        { status: 400 }
      ),
    };
  }

  // Issue #4274: the brief flag, before anything is resolved (nothing recorded).
  // Issue #4227 (S-B): with the screen's choice (`decline`, `briefDetail`, `briefBoundary`).
  const briefRefusal = validateBriefChoice(body);
  if (briefRefusal !== null) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: briefRefusal },
        { status: 400 }
      ),
    };
  }
  // Issue #4344: the ask field, before anything is resolved (nothing recorded).
  if (!isValidAskField(body.ask)) {
    return { ok: false, response: NextResponse.json({ error: ASK_FIELD_INVALID }, { status: 400 }) };
  }
  // Issue #4437: the origin's type, before anything is resolved (nothing recorded).
  const origin = readBodyOrigin(body.origin);
  if (!origin.ok) {
    return { ok: false, response: NextResponse.json({ error: origin.error }, { status: 400 }) };
  }
  // Issue #4673: the operation key's shape, before anything is resolved (nothing recorded).
  const operationKey = readOperationKeyField(body as unknown as Record<string, unknown>);
  if (!operationKey.ok) return { ok: false, response: operationKey.response };
  const strictBrief = isStrictBriefChoice(body);
  if (strictBrief && isSlashCommandBody(trimmedContent)) {
    return { ok: false, response: NextResponse.json({ error: STRICT_BRIEF_NOT_FOR_COMMAND }, { status: 400 }) };
  }

  // Validate the requested CLI tool ID (DR4-002: fixed error text, no raw
  // input reflection) before it is used to resolve the instance.
  const requestedCliToolId = body.cliToolId || undefined;
  if (requestedCliToolId && !VALID_CLI_TOOL_IDS.includes(requestedCliToolId)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: `Invalid CLI tool ID. Must be one of: ${VALID_CLI_TOOL_IDS.join(', ')}` },
        { status: 400 }
      ),
    };
  }

  // Issue #868: Resolve the agent instance. When omitted, the primary instance
  // (instanceId === cliToolId) is used, preserving legacy single-session behavior.
  // The instance ID is embedded in tmux session names, so it must match the safe
  // identifier pattern to prevent command injection.
  if (body.instanceId !== undefined && !isValidInstanceId(body.instanceId)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'Invalid instanceId. Must be an alphanumeric/underscore/hyphen identifier.' },
        { status: 400 }
      ),
    };
  }
  // Issue #4449: a send for a task goes to the task's recorded target (the one judged).
  const taskTarget = readTaskTarget(db, id, { taskId: body.taskId, cliToolId: requestedCliToolId, instanceId: body.instanceId });
  if (!taskTarget.ok) return { ok: false, response: taskTarget.response };
  const instanceId = taskTarget.value.instanceId;

  // Issue #1629: the roster is what declares which CLI tool backs an instance.
  // Without this the tool came from the worktree default, so `--instance codex`
  // started Claude in a session named `mcbd-claude-<worktree>-codex`.
  //
  // Issue #1925 / #2491: resolution goes through the one shared resolver
  // (design §4 D5). This route was the last caller of the older
  // `resolveInstanceCliTool`, whose chain takes an explicit tool whenever the
  // roster has no row for the instance — so #2487's rule, that a tool-named
  // instance id declares its tool with or without a roster row (the #868
  // primary anchor), could not reach here. `POST /send {instanceId:
  // 'antigravity', cliToolId: 'command-code'}` therefore answered 201 and
  // started `mcbd-command-code-<wt>-antigravity`, a session nothing that names
  // the instance alone ever reads.
  //
  // Strict, like the other side-effect routes (`kill-session` / `terminal` /
  // `respond` / `auto-yes` POST, DR3-015): sending types into a session, and
  // with two contradicting declarations of which agent is meant, refusing is
  // the only answer that cannot land the message in the wrong pane.
  const resolution = resolveSessionTargetStrict(db, id, {
    instanceId,
    requestedCliTool: taskTarget.value.requestedCliTool,
  });
  if (!resolution.ok) {
    return { ok: false, response: sessionTargetConflictResponse(resolution.conflict) };
  }

  // Which CLI tool to use (request/roster > primary anchor > worktree setting
  // > default). The resolver only ever answers with a CLIToolType — every
  // stage is guarded by `isCliToolType` — so the second `VALID_CLI_TOOL_IDS`
  // check this line used to carry had become unreachable. The one that still
  // matters is the check on `body.cliToolId` above, which runs on raw input.
  const cliToolId = resolution.target.cliToolId;
  const targetRefusal = refuseSendForTool(body, cliToolId);
  if (targetRefusal) return { ok: false, response: targetRefusal };

  return {
    ok: true,
    value: {
      trimmedContent,
      requestedCliToolId: taskTarget.value.requestedCliTool,
      instanceId,
      target: resolution.target,
      origin: origin.origin,
      operationKey: operationKey.operationKey,
    },
  };
}

/**
 * The checks of {@link validateSendRequest} that depend on the tool the send goes to
 * (Issue #4466 PR1a): given that tool, the 400 for a strict brief choice it has no session
 * boundaries for, or a `model` it cannot take; null when neither. Synchronous; reads only.
 */
export function refuseSendForTool(
  body: Pick<SendMessageRequest, 'brief' | 'briefDetail' | 'model'>,
  cliToolId: CLIToolType,
): NextResponse | null {
  if (isStrictBriefChoice(body) && !BOUNDARY_TOOLS.has(cliToolId)) {
    return NextResponse.json({ error: STRICT_BRIEF_NOT_FOR_TOOL }, { status: 400 });
  }

  const modelRefusal = validateSendModel(body.model, cliToolId);
  if (modelRefusal) return modelRefusal;
  return null;
}

/**
 * The 400 for a `model` the resolved tool cannot take or a name it rejects;
 * null when there is no model or it is valid.
 */
export function validateSendModel(
  model: string | undefined,
  cliToolId: CLIToolType,
): NextResponse | null {
  // Issue #576/#588/#989: Validate model parameter via shared validator (DR1-003)
  //
  // Issue #2048 kept opencode OUT of this list on purpose, having measured
  // what including it would have to mean. opencode's model is a *launch* flag
  // (`-m provider/model`) and its variant is not a launch flag at all, so
  // `--model` on a send could only be honoured by restarting the pane or by
  // driving the TUI's own model picker — and that picker rewrites the
  // operator's **global default model**, the same trap `/model` is for Claude
  // (#1495). A per-instance setting is the channel instead
  // (`PUT /api/worktrees/:id/instances/opencode`), which is durable, visible,
  // and applies without touching anybody's defaults. Switching a *running*
  // opencode session is Issue #2046's question.
  //
  // Issue #2771 adds claude, on antigravity's terms rather than copilot's:
  // `claude --model` is a launch flag, and the in-session switch is the very
  // `/model` trap named above. So it is honoured when this send STARTS the
  // session and refused when the session is already running — see `refuseModelOnRunningSession` in send-session-start.ts.
  //
  // Issue #4775 (PR2) adds opencode-v2 on the same terms: a new launch creates its
  // conversation with the model through the server (`POST /api/session`) and opens
  // the TUI on it, so no picker and no global default is touched; a running one is
  // refused. `providerID/modelID#variant`, the variant required.
  if (model) {
    // model is only supported for copilot, antigravity, claude and opencode-v2.
    // The refusal's wording is kept as it was (tests fix it; Issue #4775 leaves it).
    if (cliToolId !== 'copilot' && cliToolId !== 'antigravity' && cliToolId !== 'claude' && cliToolId !== OPENCODE_V2_CLI_TOOL_ID) {
      return NextResponse.json(
        { error: 'The model parameter is only supported for copilot, antigravity and claude agents', code: MODEL_REFUSED_CODE },
        { status: 400 }
      );
    }
    const modelValidation = cliToolId === 'antigravity'
      ? validateAntigravityModelName(model)
      : cliToolId === 'claude'
        ? validateClaudeModelName(model)
        : cliToolId === OPENCODE_V2_CLI_TOOL_ID
          ? validateOpencodeV2ModelName(model)
          : validateCopilotModelName(model);
    if (!modelValidation.valid) {
      return NextResponse.json(
        { error: `Invalid model name: ${modelValidation.reason}${cliToolId === 'claude' ? `. ${CLAUDE_MODEL_EXAMPLES}` : ''}`, code: MODEL_REFUSED_CODE },
        { status: 400 }
      );
    }
  }
  return null;
}

/**
 * The tool a refusal's `respond` names (Issue #4049), for {@link respondAgentFor}.
 */
export function resolveRespondAgent(
  db: Database.Database,
  id: string,
  requestedCliToolId: CLIToolType | undefined,
  instanceId: string | undefined,
): CLIToolType | undefined {
  // Issue #4049: a refusal's `respond` must reach the tool this request named.
  // A bare `respond` resolves as a request naming nothing does, so the tool is
  // named only when the request named one (and no instance) and it is not that.
  const unqualified = requestedCliToolId && !instanceId ? resolveSessionTargetStrict(db, id, {}) : null;
  return respondAgentFor(
    requestedCliToolId,
    instanceId,
    unqualified?.ok ? unqualified.target.cliToolId : undefined,
  );
}
