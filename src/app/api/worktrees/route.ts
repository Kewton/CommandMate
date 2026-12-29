/**
 * API Route: GET /api/worktrees
 * Returns all worktrees sorted by updated_at DESC
 * Optionally filter by repository: GET /api/worktrees?repository=/path/to/repo
 *
 * Issue #2060 splits the response into the two halves it has always computed
 * together — the DB rows (the "list") and the tmux-derived session status — and
 * gives the caller a way to ask for the first without paying for the second
 * (`?includeStatus=0`). It also makes the split measurable: every read of the
 * list emits one structured record with the two timings side by side and the
 * counters that explain them.
 *
 * Issue #5022: requests that ask the same thing at about the same time share one
 * read, which always begins after each of them came.
 */

import { NextRequest, NextResponse } from 'next/server';

// Force dynamic rendering - this route uses searchParams and database access
export const dynamic = 'force-dynamic';
import { getDbInstance } from '@/lib/db/db-instance';
import { getWorktrees, getRepositories, getMessages, markPendingPromptsAsAnswered, getAgentInstances } from '@/lib/db';
import { listSessions } from '@/lib/tmux/tmux';
import { isTmuxUnansweredError } from '@/lib/tmux/tmux-answer';
import { createCachedOwnershipMatcher, ownedSessionNameSet } from '@/lib/cli-tools/session-ownership';
import { closeSessionListReading, startSessionListReading } from '@/lib/cli-tools/session-display-snapshot';
import {
  createStatusDetectionMetrics,
  detectWorktreeSessionStatus,
  type WorktreeSessionStatus,
} from '@/lib/session/worktree-status-helper';
import { startWorktreeWaitingObservations } from '@/lib/session/waiting-episode-binding';
import { parseIncludeParam, parseIncludeStatusParam } from '@/lib/api/worktrees-include-parser';
import { createWorktreesListBatch } from '@/lib/api/worktrees-list-batch';
import { isWorktreeStalled } from '@/lib/detection/stalled-detector';
import { getNextAction, getReviewStatus } from '@/lib/session/next-action-helper';
import { resolveAgentInstances } from '@/lib/session/agent-instances-resolver';
import { getAllSessionNotes, type SessionNote } from '@/lib/db/agent-instances-db';
import { getLastMessageAtByInstance } from '@/lib/db/chat-db';
import { getDefaultSelectedAgents } from '@/lib/db/app-settings-db';
import { resolveSelectedAgents } from '@/lib/selected-agents-validator';
import { deriveSessionStatus, isUnclassifiedCliStatus } from '@/lib/session/status-mapping';
import {
  getEnabledAutoYesAnswerModeByWorktree,
  getEnabledAutoYesByWorktree,
  getRestartReleasedAutoYesByWorktree,
} from '@/lib/auto-yes-state';
import { isSessionAutoYesBlockedByContract } from '@/lib/polling/auto-yes-policy';
import { getSessionNamespace } from '@/lib/cli-tools/session-namespace';
import { createLogger } from '@/lib/logger';
import type { PromptType } from '@/types/models';
import type { AutoYesInstanceSummary } from '@/types/auto-yes';

const logger = createLogger('api/worktrees');

/**
 * Above this, one read of the list is also logged at `warn` (Issue #2060).
 *
 * The per-read record itself is `debug`: the sidebar polls this route every
 * few seconds, so an unconditional `info` line would be the noisiest thing in
 * the log for a number that is uninteresting when it is normal. `warn` is
 * reserved for the case an operator actually wants to find after the fact —
 * a poll that took longer than the poll interval.
 */
const SLOW_LIST_THRESHOLD_MS = 1000;

/** Milliseconds at 0.1ms resolution; full float precision is noise in a log. */
function roundMs(ms: number): number {
  return Math.round(ms * 10) / 10;
}

/** What a request asks for. Every parameter this route reads is here. */
interface ListQuestion {
  repository: string | null;
  includeStatus: boolean;
  includeReview: boolean;
}

/** One answer, shared by the requests of a read; each of them builds its own response. */
interface ListAnswer {
  status: number;
  body: unknown;
}

const listBatch = createWorktreesListBatch<ListAnswer>();

export async function GET(request: NextRequest) {
  // Check for query parameters
  const searchParams = request.nextUrl?.searchParams;
  // Issue #2060: additive opt-OUT. Absent means "status included", which is
  // what every caller written before this parameter existed asks for.
  const includeStatus = parseIncludeStatusParam(searchParams?.get('includeStatus') ?? null);
  const question: ListQuestion = {
    repository: searchParams?.get('repository') || null,
    includeStatus,
    // The review block is derived from the status, so without it there is none.
    includeReview: includeStatus && parseIncludeParam(searchParams?.get('include') ?? null).has('review'),
  };

  // Issue #5022: the key holds the whole question, or requests would get each
  // other's answer. As JSON, because a repository path may contain any separator.
  const key = JSON.stringify([question.repository, question.includeStatus, question.includeReview]);
  const answer = await listBatch.request(key, () => readWorktreesList(question));
  return NextResponse.json(answer.body, { status: answer.status });
}

/**
 * One read of the list. The DB is read before the first `await`: the batch counts
 * on a read holding everything written before it began.
 */
async function readWorktreesList({
  repository,
  includeStatus,
  includeReview,
}: ListQuestion): Promise<ListAnswer> {
  const startedAt = performance.now();
  try {
    const db = getDbInstance();

    // ---- Phase 1: the list. Local SQLite only, no tmux. -------------------
    const dbStartedAt = performance.now();
    const worktrees = getWorktrees(db, repository ?? undefined);
    // Get repository list
    const repositories = getRepositories(db);
    // Issue #878: include the agent-instance roster so the sidebar can
    // aggregate per-instance status (matches the single worktree API).
    // Resolved here rather than inside the status loop so that the two phases
    // below are timed for what they actually are: this is a DB read and belongs
    // to the list, not to the tmux pass.
    const agentInstancesByWorktree = new Map(
      worktrees.map((worktree) => [
        worktree.id,
        resolveAgentInstances(db, worktree.id, worktree.selectedAgents),
      ])
    );
    // Issue #2065: the list is the payload every polling client already reads,
    // so it is where the server-wide default rides along. Clients keep a
    // module-scope mirror of it (`@/config/default-agents`) for the handful of
    // fallbacks that run before — or without — a per-worktree payload. One more
    // point query on a table with a handful of rows; it is inside the `dbMs`
    // window on purpose, because that is what it is.
    const defaultSelectedAgents = resolveSelectedAgents({
      appSettings: getDefaultSelectedAgents(db),
    });
    // Issue #2427: the per-session notes, as a SEPARATE map rather than a field
    // on each `agentInstances` entry. `AgentInstance` is the roster PATCH's
    // input shape as much as its output, so a note on it would become something
    // every roster writer has to echo back or silently destroy — which is the
    // same reason the storage is its own table (migration v61). One statement
    // for the whole server, inside the `dbMs` window because that is what it is;
    // a point query per worktree would multiply the poll every open client makes.
    const sessionNotesByWorktree = getAllSessionNotes(db);
    // Issue #2838: each session row's own time (one GROUP BY for the server),
    // so the sidebar's "newest first" sorts instances, not their worktree.
    // A refinement of `updatedAt` rather than something the list stands on: if
    // it cannot be read, the rows fall back to the worktree time instead of the
    // whole list failing.
    let lastActivityByWorktree = new Map<string, Record<string, Date>>();
    try {
      lastActivityByWorktree = getLastMessageAtByInstance(db);
    } catch (error) {
      logger.error('list:last-activity-failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const dbMs = performance.now() - dbStartedAt;

    // ---- Phase 2: the status. Every tmux round-trip lives here. -----------
    const metrics = createStatusDetectionMetrics();
    const statusByWorktree = new Map<string, WorktreeSessionStatus>();
    let tmuxSessionCount = 0;
    let statusMs = 0;
    // Split one level finer than the Issue asks for, because the two halves have
    // different fixes: `listSessions()` is ONE `tmux list-sessions` whose cost is
    // independent of how many worktrees exist, while the probe fan-out below is
    // the part that scales — and it scales with running sessions, not rows.
    let listSessionsMs = 0;
    let probeMs = 0;

    if (includeStatus) {
      const statusStartedAt = performance.now();
      // Issue #3798: the waiting episodes' starts, fixed before the list below —
      // a session that starts (and opens a wait) after it must not be ended as
      // gone by a probe that never saw it.
      const observationStarts = new Map(
        worktrees.map((worktree) => [worktree.id, startWorktreeWaitingObservations(worktree.id)])
      );
      // Issue #405: Batch query all tmux sessions once (N+1 elimination)
      // Issue #5027: with no answer the list is still served, with the statuses
      // last confirmed (the reading stays open, which tells the detection so).
      // Only for that: any other failure is this read's failure.
      const listReading = startSessionListReading();
      let tmuxSessions: Awaited<ReturnType<typeof listSessions>> = [];
      try {
        tmuxSessions = await listSessions();
        closeSessionListReading(listReading, tmuxSessions);
      } catch (error: unknown) {
        if (!isTmuxUnansweredError(error)) throw error;
        logger.warn('list:sessions-unanswered', { error: error.message });
      }
      listSessionsMs = performance.now() - statusStartedAt;
      tmuxSessionCount = tmuxSessions.length;
      // Issue #2865: a session counts as this worktree's only when it was created
      // in this worktree's directory — a same-named session another CommandMate
      // server started is not "running" here. realpath memoized per request.
      const ownershipMatcher = createCachedOwnershipMatcher();

      const probeStartedAt = performance.now();
      await Promise.all(
        worktrees.map(async (worktree) => {
          const status = await detectWorktreeSessionStatus(
            worktree.id,
            ownedSessionNameSet(tmuxSessions, worktree.path, ownershipMatcher),
            db,
            getMessages,
            markPendingPromptsAsAnswered,
            getAgentInstances,
            metrics,
            observationStarts.get(worktree.id),
            listReading,
          );
          statusByWorktree.set(worktree.id, status);
        })
      );
      probeMs = performance.now() - probeStartedAt;
      statusMs = performance.now() - statusStartedAt;
    }

    // ---- Phase 3: compose. -------------------------------------------------
    // Issue #2512: armed Auto-Yes per instance, so a `/sessions` tile can show
    // its toggle without one `GET /auto-yes` per tile. Neither phase above:
    // the source is the in-memory Auto-Yes map (no SQLite, no tmux), one pass
    // for the whole server, and it costs nothing next to `probeMs`
    // (docs/design/sessions-tile-polling-2511.md §3.4).
    //
    // Issue #3723: an armed instance whose contract says `autoYes.mode: 'off'`
    // carries `blockedByContract: true` — read through the poller's own policy
    // lookup (5 s cache), and only for ARMED instances, so a server with nothing
    // armed reads no task row at all.
    const autoYesByWorktree = getEnabledAutoYesByWorktree(isSessionAutoYesBlockedByContract);
    // Issue #3730: instances whose grant the last server restart released, as
    // `{ [instanceId]: 'server-restart' }`. A map of its own, beside
    // `autoYesByInstance` rather than in it: every reader of that map counts an
    // entry as armed. Omitted from a row with none, so the row is the shape it
    // was.
    const restartReleasedByWorktree = getRestartReleasedAutoYesByWorktree();
    // Issue #3863: the answer mode of each armed instance, as
    // `{ [instanceId]: 'recommended' | 'careful' }`, so a `/sessions` tile can
    // label its toggle as the worktree screen does. Beside `autoYesByInstance`
    // (its entries' shape is pinned, #2512) and omitted from a row with nothing
    // armed, like the stop reasons above.
    const answerModeByWorktree = getEnabledAutoYesAnswerModeByWorktree();
    const worktreesWithStatus = worktrees.map((worktree) => {
      const agentInstances = agentInstancesByWorktree.get(worktree.id) ?? [];
      const status = statusByWorktree.get(worktree.id);
      // Issue #2427: `{}` rather than an omitted key, so a client reading
      // `sessionNotes[instanceId]` never has to guard the map itself. It rides
      // the list on BOTH paths below, including `?includeStatus=0`: a note is a
      // DB row, so nothing about it is "not measured" when tmux is not asked.
      const sessionNotes: Record<string, SessionNote> =
        sessionNotesByWorktree[worktree.id] ?? {};
      // Issue #2512: the same `{}` rule and the same two paths as the notes —
      // Auto-Yes is server state, not a tmux reading.
      const autoYesByInstance: Record<string, AutoYesInstanceSummary> =
        autoYesByWorktree.get(worktree.id) ?? {};
      // Issue #2838: a DB value, so it rides both paths like the notes.
      const lastActivityByInstance: Record<string, Date> =
        lastActivityByWorktree.get(worktree.id) ?? {};
      const restartReleased = restartReleasedByWorktree.get(worktree.id);
      const autoYesStopReason = restartReleased ? { autoYesStopReasonByInstance: restartReleased } : {};
      const answerModes = answerModeByWorktree.get(worktree.id);
      const autoYesAnswerMode = answerModes ? { autoYesAnswerModeByInstance: answerModes } : {};

      // `?includeStatus=0`: the status keys are OMITTED rather than zeroed. All
      // of them are optional on `Worktree`, and absence is the only honest way
      // to say "not measured" — a row of `false`s is indistinguishable from a
      // worktree with nothing running, and would render as a confident `idle`
      // dot. The review block goes with it: `nextAction` / `reviewStatus` are
      // derived from the status, so there is nothing to derive them from.
      if (!status) {
        return { ...worktree, agentInstances, sessionNotes, autoYesByInstance, lastActivityByInstance, ...autoYesStopReason, ...autoYesAnswerMode };
      }

      const base = {
        ...worktree,
        ...status,
        agentInstances,
        sessionNotes,
        autoYesByInstance,
        lastActivityByInstance,
        ...autoYesStopReason,
        ...autoYesAnswerMode,
      };

      // Issue #600: Add review fields when ?include=review
      if (includeReview) {
        const cliToolId = worktree.cliToolId ?? 'claude';
        const stalled = isWorktreeStalled(worktree.id, cliToolId);
        // Issue #2810: a stalled session whose frame no rule could read is still
        // stalled. Since #2775 its `running` (the detector's floor) raises no
        // activity flag, so the triple folds back to `ready` and the review
        // fields would say "Send message" instead of "Check stalled". The stall
        // is an observation of its own (the Auto-Yes poller has heard nothing),
        // so for the stalled case only, the detector's `running` is handed back.
        // An unreadable frame that is not stalled stays `ready` (#2775 does not
        // call it running), and `=== 'ready'` leaves a waiting / running read
        // from another tool as it was.
        const foldedStatus = deriveSessionStatus(status);
        const sessionStatus =
          foldedStatus === 'ready' && stalled && isUnclassifiedCliStatus(status.sessionStatusByCli[cliToolId])
            ? 'running'
            : foldedStatus;
        // Derive promptType from status helper - approximate from isWaitingForResponse
        const promptType: PromptType | null = status.isWaitingForResponse ? 'approval' : null;
        const nextAction = getNextAction(sessionStatus, promptType, stalled);
        const reviewStatus = getReviewStatus(
          worktree.status ?? null,
          sessionStatus,
          promptType,
          stalled
        );

        return {
          ...base,
          isStalled: stalled,
          nextAction,
          reviewStatus,
        };
      }

      return base;
    });

    const totalMs = performance.now() - startedAt;
    // Issue #2060: ONE record, with the breakdown in it. `captureCount` beside
    // `tmuxSessionCount` is the whole point — captures scale with RUNNING
    // sessions, not with `worktreeCount`, and only the pair shows that.
    const timing = {
      totalMs: roundMs(totalMs),
      dbMs: roundMs(dbMs),
      statusMs: roundMs(statusMs),
      listSessionsMs: roundMs(listSessionsMs),
      probeMs: roundMs(probeMs),
      worktreeCount: worktrees.length,
      repositoryCount: repositories.length,
      tmuxSessionCount,
      probeCount: metrics.probeCount,
      captureCount: metrics.captureCount,
      healthCheckCount: metrics.healthCheckCount,
      includeStatus,
      includeReview,
    };
    logger.debug('list:timing', timing);
    if (totalMs >= SLOW_LIST_THRESHOLD_MS) {
      logger.warn('list:slow', timing);
    }

    return {
      status: 200,
      body: {
        worktrees: worktreesWithStatus,
        repositories,
        // Issue #2065: unconditional, unlike `statusIncluded` below. It costs
        // nothing to compute, it is the same for every caller, and the clients
        // that need it are exactly the ones that never pass a query string.
        defaultSelectedAgents,
        // Issue #2867: the namespace this server names its tmux sessions with
        // (null = legacy names), so `commandmate ls --json` can print a name it
        // cannot compute itself. Once per response rather than per row: the
        // sidebar polls this route, and every row would carry the same value.
        tmuxSessionNamespace: getSessionNamespace(),
        // Only present when the caller opted out, so the default response shape
        // is byte-for-byte what it was before #2060.
        ...(includeStatus ? {} : { statusIncluded: false }),
      },
    };
  } catch (error) {
    logger.error('error-fetching-worktrees:', { error: error instanceof Error ? error.message : String(error) });
    return { status: 500, body: { error: 'Failed to fetch worktrees' } };
  }
}
