/**
 * The one call every agent's `startSession` makes when it creates a pane
 * (Issue #1759, seam S8).
 *
 * `beginAgentEventGeneration` fences a recreated session off from the previous
 * process's events: the state is keyed by (worktree, tool, instance), a key the
 * new session reuses verbatim, so without the fence the *old* process's last
 * `user_prompt_submit` reads as the new one's and a freshly started session
 * publishes `running` before anybody has typed into it (#1723).
 *
 * Before this Issue there was exactly one call to it in the entire codebase —
 * `claude-session.ts`, on the creation path. Every other tool starts through
 * its own `startSession` in `src/lib/cli-tools/<tool>.ts` and has no fence at
 * all. That was invisible while Claude was the only tool emitting events, and
 * becomes a real defect the moment Phase 4-2 lands: codex would inherit the
 * previous codex process's verdict on every restart.
 *
 * So the fence is a helper a `startSession` can call without knowing anything
 * about the event system, and Claude's call now goes through it. Adding a tool
 * means adding this one line to that tool's creation path — see
 * `docs/design/agent-event-source-interface.md`.
 *
 * ## Where it goes in `startSession`
 *
 * On the **creation** path only, and **before** the pane is created:
 *
 *  - not on the reuse path — a `startSession` that finds a healthy session and
 *    returns is the same generation, and fencing there would throw away a
 *    still-valid verdict on every reconnect;
 *  - before creation, so there is no window in which a live pane is judged
 *    against a stale generation;
 *  - unconditionally, even if the launch then fails — falling back to the
 *    screen scraper is always safe, and trusting a dead session's events is
 *    not.
 *
 * @module lib/session/agent-session-lifecycle
 */

import { getAgentEventSource } from '@/lib/hooks/sources';
import type { AgentInstanceRef, AgentLaunchContext, AgentLaunchPlan } from '@/lib/hooks/sources';
import {
  beginAgentEventGeneration,
  getAgentEventDropCounts,
} from '@/lib/session/agent-event-state';
import { archiveSupersededSessionMessages } from '@/lib/session/session-generation-archive';
import { markSessionStarting } from '@/lib/session/session-starting-state';
import { beginEnterFallbackSession } from '@/lib/polling/auto-yes-enter-fallback-state';
import {
  beginCodexTurnSeat,
  moveCodexTurnSeats,
  type CodexTurnSeatMove,
} from '@/lib/session/codex-turn-binding';
import { invalidateInstanceInput } from '@/lib/session/instance-input-lock';
import { notePromptSubmitSession } from '@/lib/session/prompt-submit-receipt';
import { noteLaunchProcessReplaced, renderLaunchCommandWithRole } from '@/lib/session/role-launch';
import { quoteResolvedExecutable } from '@/lib/cli-tools/launch-executable';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { openLaunchBoundary } from '@/lib/session/session-boundary';
import { createLogger } from '@/lib/logger';

const logger = createLogger('lib/session/agent-session-lifecycle');

/**
 * Open a new event generation for an agent instance that is about to start,
 * and retire the previous process's chat history (Issue #2444).
 *
 * Safe to call for a tool that emits nothing: the fence is a timestamp, and a
 * tool with no events simply never has any to fence.
 *
 * The archive rides here rather than in its own seam because this function is
 * already the answer to "a new agent process is being created for this
 * (worktree, instance)" — the one fact that distinguishes a replacement from a
 * reconnect, and the fact `chat_messages.archived` needs. See
 * `lib/session/session-generation-archive` for why observing the *death*
 * instead would archive live conversations. Note that the boundary is this call
 * and not the adoption mark: codex's and opencode's relaunch paths run
 * `reconcileExistingSession`, which sets an adoption mark, so a reader of that
 * mark would miss exactly the endings this exists for.
 *
 * @param target - The instance being created
 * @param at - Epoch ms; defaults to now
 */
export function beginAgentSession(target: AgentInstanceRef, at: number = Date.now()): void {
  // Issue #3179: the launch is in progress from here until
  // `BaseCLITool.startSession` returns or throws (it clears the record in a
  // `finally`). First, so the screen stops reading the about-to-be-created pane
  // as a running agent before anything else here can fail.
  // Issue #3195: the record is written under the token `startSession` is
  // running the launch with (an `AsyncLocalStorage`, read inside
  // `markSessionStarting`), which is how that `finally` knows the record is
  // its own. A second call from the same launch (codex's
  // `relaunchIntoSamePane`) rewrites the same launch's record.
  markSessionStarting(target.worktreeId, target.cliToolId, target.instanceId, at);

  // Issue #4115: a second call from one launch means its process was replaced,
  // so the role's generation moves on with it. The role itself does not change.
  noteLaunchProcessReplaced(target);

  const before = getAgentEventDropCounts(
    target.worktreeId,
    target.cliToolId,
    target.instanceId
  ).decisionEvicted;

  beginAgentEventGeneration(target.worktreeId, target.cliToolId, target.instanceId, at);

  // Issue #3397: Auto-Yes's Enter belongs to the process whose screen it went
  // to. A relaunch does not stop the Auto-Yes poller, so the record (and the
  // poller's keys, through the epoch) are expired here, with the generation.
  beginEnterFallbackSession(target.worktreeId, target.cliToolId, target.instanceId);

  // Issue #3945: the composer is a new process's. A carried paste mark of the
  // old one no longer describes it, sends still waiting for the old composer
  // must not type into this one, and an old send still in flight loses its
  // ticket. A send relaunching its own pane keeps its own (see
  // `invalidateInstanceInput`). In memory only; a name that does not resolve
  // has no lock to expire.
  try {
    const sessionName = resolveSessionName(target.cliToolId, target.worktreeId, target.instanceId);
    invalidateInstanceInput(sessionName);
    // Issue #4035: the new process's first prompt is confirmed by its own
    // `UserPromptSubmit`, which is looked up by this session name.
    notePromptSubmitSession(sessionName, target, at);
  } catch (error) {
    logger.warn('instance-input-invalidate-failed', {
      worktreeId: target.worktreeId,
      cliToolId: target.cliToolId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // Issue #4839: the conversation, the last prompt and the last send of the replaced
  // codex say nothing about this one. Reads the ledger, writes memory only; never throws.
  beginCodexTurnSeat(target);

  const after = getAgentEventDropCounts(
    target.worktreeId,
    target.cliToolId,
    target.instanceId
  ).decisionEvicted;

  const source = getAgentEventSource(target.cliToolId);
  logger.info('agent-session-generation-begun', {
    worktreeId: target.worktreeId,
    cliToolId: target.cliToolId,
    instanceId: target.instanceId ?? target.cliToolId,
    transport: source.transport,
    // Issue #1930: approvals the replaced process was holding, discarded with
    // it. Usually zero. A non-zero count on a *routine* restart is the
    // interesting case — it says a session was recreated while somebody was
    // blocked on a dialog, which is a thing an operator would otherwise only
    // learn by noticing their `respond` no longer has anything to answer.
    decisionsEvicted: after - before,
  });

  // Issue #4274: a new process is a conversation boundary (a reconnect never gets
  // here). The ledger row the next send's brief is claimed against; fails open.
  openLaunchBoundary(target, at);

  // Issue #2444: the rows the replaced process wrote are a previous session's
  // history now. Inside a `try` and after the fence on purpose — this module
  // otherwise touches nothing but memory, and a database that is missing,
  // locked or mid-migration must cost a log line, never a session that refuses
  // to start. It is also a no-op by construction wherever there is no database
  // to reach (see `resolveSessionArchiveDatabase`), which is what keeps the
  // suites that call this with tmux mocked and no DB at all unchanged.
  try {
    archiveSupersededSessionMessages(target);
  } catch (error) {
    logger.warn('session-generation-archive-failed', {
      worktreeId: target.worktreeId,
      cliToolId: target.cliToolId,
      instanceId: target.instanceId ?? target.cliToolId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * A session rename changes only the session name, not the codex process (Issue #4839).
 * Carry the memory that a launch clears to each renamed seat.
 */
export function moveSessionTurnMemory(moves: ReadonlyArray<CodexTurnSeatMove>): void {
  moveCodexTurnSeats(moves);
}

/**
 * The command that starts this agent, with whatever config it needs written
 * first (S3 / S4).
 *
 * A thin pass-through to the tool's source, and the reason a session module
 * does not import a settings generator: which file gets written, and whether
 * one gets written at all, is the source's business.
 *
 * Never throws outside UAT isolation — see `AgentEventSource.prepareLaunch`. A
 * tool whose config could not be written starts bare, which is the pre-#1722
 * status quo. Under `CM_UAT_ISOLATION=1` codex and antigravity throw instead
 * (Issue #3360), and under `own-home` claude too when its settings directory
 * is outside the dedicated user's HOME (Issue #3312), so call this before
 * creating the tmux session.
 *
 * @param context - The instance, its executable, and the worktree it runs in
 * @returns The command, its environment, and the config file when one landed
 */
export function prepareAgentLaunch(context: AgentLaunchContext): AgentLaunchPlan {
  return getAgentEventSource(context.target.cliToolId).prepareLaunch(context);
}

/**
 * The single line a `startSession` types into its pane (Issue #1846).
 *
 * `prepareAgentLaunch` returns a plan whose environment is *data*; this is the
 * one function that turns that data into shell assignments. Before #1846 four
 * sources each wrote their own `NAME=value ` prefix onto `plan.command`, so
 * "does this launcher apply the environment?" was answered four times, by
 * accident, and a fifth source that forgot would have produced a session whose
 * hooks fire and cannot be attributed — no error, events landing on the wrong
 * instance.
 *
 * Callers that need the settings path as well should call
 * {@link prepareAgentLaunch} and render the plan themselves; every caller in
 * `src/lib/cli-tools/` wants only the line.
 *
 * @param context - The instance, its executable, and the worktree it runs in
 * @returns `NAME='value' … command`, ready for `sendKeys`
 * @throws {RoleLaunchRefusedError} This launch's role cannot be applied (Issue #4115)
 */
export function buildAgentLaunchCommandLine(context: AgentLaunchContext): string {
  // Issue #4115: the role, when this runs inside a launch that has one. Applied
  // here because every driver gets its line here, and outside `prepareLaunch`
  // because that one fails open, and a role must not.
  // Issue #4939: an absolute path some sources hand back unquoted is quoted here.
  return renderLaunchCommandWithRole(context, quoteResolvedExecutable(context, prepareAgentLaunch(context)));
}
