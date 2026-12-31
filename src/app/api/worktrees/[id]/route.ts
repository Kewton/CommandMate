/**
 * API Route: /api/worktrees/:id
 * GET: Returns a specific worktree by ID
 * PATCH: Updates worktree properties (e.g., description, link, favorite, status)
 *
 * Issue #4117: PATCH takes `expectedRosterRevision`. The roster write replaces the
 * whole list, so a client holding an older one would erase what
 * `POST /instances/roles` created. A stale revision is a 409 before anything is
 * written, and a client that sends none is not checked. GET answers `rosterRevision`
 * with the roster, read together, so a client can hold the pair before its first save.
 *
 * Issue #4132: a roster PATCH may carry an `Idempotency-Key` header, as `POST
 * /instances/roles` does, and `POST /instances/roles/settle` asks what it came to. The same
 * key sent again writes nothing and answers `replayed: true`. A PATCH with no key, or of no
 * roster, is as it was. Design: `docs/design/agent-roles-adapters.md` §15.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getDbInstance } from '@/lib/db/db-instance';
import { getWorktreeById, updateWorktreeDescription, updateWorktreeLink, updateFavorite, updateStatus, updateCliToolId, updateSelectedAgents, updateVibeLocalModel, updateVibeLocalContextWindow, getMessages, markPendingPromptsAsAnswered, getInitialBranch, getAgentInstances, setAgentInstances, AgentInstanceLimitError, InvalidAgentInstanceError } from '@/lib/db';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { CLI_TOOL_IDS, OLLAMA_MODEL_PATTERN, isValidVibeLocalContextWindow, VIBE_LOCAL_CONTEXT_WINDOW_MIN, VIBE_LOCAL_CONTEXT_WINDOW_MAX, type CLIToolType, type AgentInstance } from '@/lib/cli-tools/types';
import { resolveAgentInstances } from '@/lib/session/agent-instances-resolver';
import { getGitStatus } from '@/lib/git/git-utils';
import type { GitStatus } from '@/types/models';
import { isValidWorktreeId } from '@/lib/security/path-validator';
import { validateSelectedAgentsInput } from '@/lib/selected-agents-validator';
import { validateAgentInstancesInput } from '@/lib/agent-instances-validator';
import { listSessions } from '@/lib/tmux/tmux';
import { isTmuxUnansweredError } from '@/lib/tmux/tmux-answer';
import { checkSessionOwnership, ownedSessionNameSet } from '@/lib/cli-tools/session-ownership';
import { closeSessionListReading, startSessionListReading } from '@/lib/cli-tools/session-display-snapshot';
import { detectWorktreeSessionStatus } from '@/lib/session/worktree-status-helper';
import { startWorktreeWaitingObservations } from '@/lib/session/waiting-episode-binding';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { createLogger } from '@/lib/logger';
import { releaseAutoYes } from '@/lib/auto-yes-lifecycle';
import { canonicalWorktreeId } from '@/lib/git/git-route-worktree';
import { readJsonBody } from '@/lib/api/read-json-body';
import {
  computeRosterRevision,
  knownCreationKey,
  rosterWriteFingerprint,
  soleAddedInstanceId,
} from '@/lib/agent-roles/management';
import { respondToRoleError, roleErrorResponse } from '@/lib/agent-roles/route-errors';
import { recordInstanceCreationKey } from '@/lib/db/agent-roles-db';
import { INSTANCE_CREATION_KEY_HEADER, INSTANCE_CREATION_KEY_PATTERN } from '@/types/agent-roles';

const logger = createLogger('api/worktrees');

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // R4-002: Validate worktree ID format
    const { id: requestedWorktreeId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);
    if (!isValidWorktreeId(id)) {
      return NextResponse.json(
        { error: 'Invalid worktree ID format' },
        { status: 400 }
      );
    }

    const db = getDbInstance();
    const worktree = getWorktreeById(db, id);

    if (!worktree) {
      return NextResponse.json(
        { error: `Worktree '${id}' not found` },
        { status: 404 }
      );
    }

    const initialBranch = getInitialBranch(db, id);

    // Issue #965: git status is independent of the tmux session list, so start
    // it immediately instead of waiting for listSessions() to resolve first.
    const gitStatusPromise = getGitStatus(worktree.path, initialBranch).catch((gitError) => {
      // Log but don't fail - git status is non-critical
      logger.error('get-apiworktrees:id-failed-to-get-git-status', { error: gitError instanceof Error ? gitError.message : String(gitError) });
      return undefined as GitStatus | undefined;
    });

    // Issue #405: Batch query all tmux sessions once (N+1 elimination). Only the
    // session status detection depends on the session name set, so it chains off
    // listSessions() while git status runs concurrently above.
    //
    // Issue #3798: the waiting episodes' starts are fixed before the list, so a
    // session that starts after it keeps the wait it opened.
    const observationStarts = startWorktreeWaitingObservations(id);
    // Issue #5027: with no answer the worktree is still served, with the statuses
    // last confirmed (the reading stays open, which tells the detection so).
    // Caught before the detection, so a failure of that is not taken for this one.
    const listReading = startSessionListReading();
    let listAnswered = true;
    const tmuxSessionsPromise = listSessions().catch((error: unknown) => {
      if (!isTmuxUnansweredError(error)) throw error;
      logger.warn('get-worktree:sessions-unanswered', { worktreeId: id, error: error.message });
      listAnswered = false;
      return [];
    });
    const sessionStatusPromise = tmuxSessionsPromise.then((tmuxSessions) => {
      if (listAnswered) closeSessionListReading(listReading, tmuxSessions);
      // Issue #2865: only sessions created in this worktree's directory count.
      const sessionNameSet = ownedSessionNameSet(tmuxSessions, worktree.path);
      return detectWorktreeSessionStatus(
        id,
        sessionNameSet,
        db,
        getMessages,
        markPendingPromptsAsAnswered,
        getAgentInstances,
        undefined,
        observationStarts,
        listReading,
      );
    });

    const [sessionStatus, gitStatus] = await Promise.all([
      sessionStatusPromise,
      gitStatusPromise,
    ]);

    // Issue #368: selectedAgents is already included in worktree from getWorktreeById
    // Issue #869: include the agent-instance roster (fallback derived from selectedAgents)
    // Issue #2867: each instance carries the tmux session name this server
    // actually uses for it — namespaced, or the legacy name it adopted — so
    // `commandmate attach` never has to assemble one it cannot know.
    const roster = resolveAgentInstances(db, id, worktree.selectedAgents);
    const agentInstances = roster.map((instance) => ({
      ...instance,
      sessionName: resolveSessionName(instance.cliTool, id, instance.id),
    }));
    return NextResponse.json(
      {
        ...worktree,
        agentInstances,
        rosterRevision: computeRosterRevision(roster),
        gitStatus,
        ...sessionStatus,
      },
      { status: 200 }
    );
  } catch (error) {
    logger.error('error-fetching-worktree:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      { error: 'Failed to fetch worktree' },
      { status: 500 }
    );
  }
}

/** The worktree as a PATCH answers it, with its session status. */
async function worktreeAfterPatch(
  db: ReturnType<typeof getDbInstance>,
  id: string,
  extra: { cliToolIdAutoUpdated?: true; replayed?: true } = {}
): Promise<NextResponse> {
  const updatedWorktree = getWorktreeById(db, id);
  const manager = CLIToolManager.getInstance();
  const cliToolId = updatedWorktree?.cliToolId || 'claude';
  const cliTool = manager.getTool(cliToolId);
  // Issue #2865: a same-named session another server created is not running here.
  const ownership = updatedWorktree
    ? await checkSessionOwnership(cliTool.getSessionName(id), updatedWorktree.path)
    : null;
  const isRunning = ownership?.verdict === 'foreign' ? false : await cliTool.isRunning(id);
  const agentInstances = resolveAgentInstances(db, id, updatedWorktree?.selectedAgents);
  return NextResponse.json(
    {
      ...updatedWorktree,
      agentInstances,
      rosterRevision: computeRosterRevision(agentInstances),
      isSessionRunning: isRunning,
      ...extra,
    },
    { status: 200 }
  );
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // R4-002: Validate worktree ID format
    const { id: requestedWorktreeId } = await params;
    const id = canonicalWorktreeId(requestedWorktreeId);
    if (!isValidWorktreeId(id)) {
      return NextResponse.json(
        { error: 'Invalid worktree ID format' },
        { status: 400 }
      );
    }

    const db = getDbInstance();

    // Check if worktree exists
    const worktree = getWorktreeById(db, id);
    if (!worktree) {
      return NextResponse.json(
        { error: `Worktree '${id}' not found` },
        { status: 404 }
      );
    }

    // Parse request body
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json(
        { error: 'Request body must be a JSON object' },
        { status: 400 }
      );
    }

    // Issue #4132: before the revision, since a resend's is stale because of its own first
    // attempt, and before any field, since a request given up on writes none of them.
    let rosterKey: { key: string; fingerprint: string } | null = null;
    const idempotencyKey = 'agentInstances' in body ? request.headers.get(INSTANCE_CREATION_KEY_HEADER) : null;
    if (idempotencyKey !== null) {
      if (!INSTANCE_CREATION_KEY_PATTERN.test(idempotencyKey)) {
        return roleErrorResponse('invalid_request', `${INSTANCE_CREATION_KEY_HEADER} must be 16-128 letters, digits, _ or -`, 400);
      }
      rosterKey = { key: idempotencyKey, fingerprint: rosterWriteFingerprint(body.agentInstances) };
      try {
        if (knownCreationKey(db, id, rosterKey.key, rosterKey.fingerprint)) {
          return await worktreeAfterPatch(db, id, { replayed: true });
        }
      } catch (keyError) {
        return respondToRoleError(keyError, logger, 'roster-key-failed');
      }
    }

    // Issue #4117: before any field of this request is written. Read fresh, not
    // from `worktree`, which predates the await on the body; nothing awaits from
    // here to the roster write, so no other request can land in between.
    if ('expectedRosterRevision' in body) {
      if (typeof body.expectedRosterRevision !== 'string') {
        return NextResponse.json(
          { error: 'expectedRosterRevision must be a string' },
          { status: 400 }
        );
      }
      const current = resolveAgentInstances(db, id, getWorktreeById(db, id)?.selectedAgents);
      const currentRevision = computeRosterRevision(current);
      if (body.expectedRosterRevision !== currentRevision) {
        return NextResponse.json(
          {
            error: 'The roster changed since it was read',
            code: 'ROSTER_CHANGED',
            rosterRevision: currentRevision,
            agentInstances: current,
          },
          { status: 409 }
        );
      }
    }

    // Track if cli_tool_id was auto-updated due to selectedAgents change
    let cliToolIdAutoUpdated = false;
    let nextCliToolId: CLIToolType = worktree.cliToolId || 'claude';

    // Update description if provided
    if ('description' in body) {
      updateWorktreeDescription(db, id, body.description);
    }

    // Update link if provided
    if ('link' in body) {
      updateWorktreeLink(db, id, body.link);
    }

    // Update favorite if provided
    if ('favorite' in body && typeof body.favorite === 'boolean') {
      updateFavorite(db, id, body.favorite);
    }

    // Update status if provided
    if ('status' in body) {
      const validStatuses = ['ready', 'in_progress', 'in_review', 'done', null];
      if (validStatuses.includes(body.status)) {
        updateStatus(db, id, body.status);
      }
    }

    // Update CLI tool ID if provided
    // R2-001: Use CLI_TOOL_IDS for validation (includes vibe-local)
    // Note: This is a UI cliToolId validation, distinct from ALLOWED_CLI_TOOLS
    // which is the security whitelist for schedule/auto-yes execution.
    if ('cliToolId' in body) {
      const validCliTools: readonly CLIToolType[] = CLI_TOOL_IDS;
      if (!validCliTools.includes(body.cliToolId)) {
        return NextResponse.json(
          { error: `Invalid cliToolId. Valid values are: ${validCliTools.join(', ')}` },
          { status: 400 }
        );
      }
      updateCliToolId(db, id, body.cliToolId);
      nextCliToolId = body.cliToolId;
    }

    // Update selected agents if provided (Issue #368)
    if ('selectedAgents' in body) {
      const validation = validateSelectedAgentsInput(body.selectedAgents);
      if (!validation.valid) {
        return NextResponse.json(
          { error: validation.error, code: 'INVALID_SELECTED_AGENTS' },
          { status: 400 }
        );
      }

      const validatedAgents = validation.value as CLIToolType[];
      updateSelectedAgents(db, id, validatedAgents);

      // R1-007: cli_tool_id consistency check
      // If current cli_tool_id is not in new selectedAgents, auto-update to selectedAgents[0]
      if (!validatedAgents.includes(nextCliToolId)) {
        const newCliToolId = validatedAgents[0];
        logger.info('worktree:auto-update-cli-tool', { from: nextCliToolId, to: newCliToolId, selectedAgents: validatedAgents });
        updateCliToolId(db, id, newCliToolId);
        nextCliToolId = newCliToolId;
        cliToolIdAutoUpdated = true;
      }
    }

    // Update agent instances if provided (Issue #869)
    // The roster is authoritative for the 1-agent-multiple-sessions UI. It is
    // kept decoupled from selectedAgents (which allows only 2-5 unique tools);
    // we only keep cli_tool_id pointing at a tool that still has an instance.
    if ('agentInstances' in body) {
      const validation = validateAgentInstancesInput(body.agentInstances);
      if (!validation.valid) {
        return NextResponse.json(
          { error: validation.error, code: 'INVALID_AGENT_INSTANCES' },
          { status: 400 }
        );
      }

      const validatedInstances = validation.value as AgentInstance[];
      // Issue #3184: the roster as it stood before this request — including the
      // implied primaries of a worktree that never stored one — so the instances
      // this PATCH drops can be named after it lands.
      const previousInstances = resolveAgentInstances(db, id, worktree.selectedAgents);
      try {
        if (rosterKey) {
          const { key, fingerprint } = rosterKey;
          db.transaction(() => {
            setAgentInstances(db, id, validatedInstances);
            recordInstanceCreationKey(db, id, key, soleAddedInstanceId(previousInstances, validatedInstances), fingerprint);
          })();
        } else {
          setAgentInstances(db, id, validatedInstances);
        }
      } catch (instanceError) {
        if (instanceError instanceof AgentInstanceLimitError || instanceError instanceof InvalidAgentInstanceError) {
          return NextResponse.json(
            { error: instanceError.message, code: 'INVALID_AGENT_INSTANCES' },
            { status: 400 }
          );
        }
        throw instanceError;
      }

      // Issue #3184: the `instance-removed` row of the Auto-Yes lifecycle table.
      // Removing an instance from the roster (the UI's remove, or the CLI's
      // `instances remove` without `--kill`) left its Auto-Yes armed, and the
      // next instance to claim the id inherited the grant. Only after the roster
      // write succeeded, and only for the (id, tool) pairs that are gone — an
      // instance that stays, or is merely re-ordered or renamed, is untouched.
      const kept = new Set(validatedInstances.map((instance) => `${instance.id}\u0000${instance.cliTool}`));
      for (const removed of previousInstances) {
        if (kept.has(`${removed.id}\u0000${removed.cliTool}`)) continue;
        releaseAutoYes('instance-removed', {
          scope: 'instance',
          worktreeId: id,
          cliToolId: removed.cliTool,
          instanceId: removed.id,
        });
      }

      // R1-007 (extended): keep cli_tool_id backed by an existing instance.
      const instanceTools = new Set(validatedInstances.map((instance) => instance.cliTool));
      if (!instanceTools.has(nextCliToolId)) {
        const newCliToolId = validatedInstances[0].cliTool;
        logger.info('worktree:auto-update-cli-tool-from-instances', { from: nextCliToolId, to: newCliToolId });
        updateCliToolId(db, id, newCliToolId);
        nextCliToolId = newCliToolId;
        cliToolIdAutoUpdated = true;
      }
    }

    // Update vibe-local model if provided (Issue #368)
    if ('vibeLocalModel' in body) {
      const model = body.vibeLocalModel;
      // Allow null (reset to default) or valid model name string
      if (model !== null) {
        if (typeof model !== 'string' || model.length === 0 || model.length > 100) {
          return NextResponse.json(
            { error: 'vibeLocalModel must be null or a string (1-100 characters)' },
            { status: 400 }
          );
        }
        if (!OLLAMA_MODEL_PATTERN.test(model)) {
          return NextResponse.json(
            { error: 'vibeLocalModel contains invalid characters' },
            { status: 400 }
          );
        }
      }
      updateVibeLocalModel(db, id, model);
    }

    // Update vibe-local context window if provided (Issue #374)
    // [S4-002] isValidVibeLocalContextWindow() includes typeof === 'number' check,
    // which protects against prototype pollution payloads (Object/Function types).
    if ('vibeLocalContextWindow' in body) {
      const ctxWindow = body.vibeLocalContextWindow;
      if (ctxWindow !== null && !isValidVibeLocalContextWindow(ctxWindow)) {
        return NextResponse.json(
          { error: `vibeLocalContextWindow must be null or an integer (${VIBE_LOCAL_CONTEXT_WINDOW_MIN}-${VIBE_LOCAL_CONTEXT_WINDOW_MAX})` },
          { status: 400 }
        );
      }
      updateVibeLocalContextWindow(db, id, ctxWindow);
    }

    // Return updated worktree with session status
    return await worktreeAfterPatch(db, id, cliToolIdAutoUpdated ? { cliToolIdAutoUpdated: true } : {});
  } catch (error) {
    logger.error('error-updating-worktree:', { error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json(
      { error: 'Failed to update worktree' },
      { status: 500 }
    );
  }
}
