/** Polling lifecycle management: start, stop, schedule, and state tracking for response polling. */

import type { CLIToolType } from '@/lib/cli-tools/types';
import { createLogger } from '@/lib/logger';
import {
  initTuiAccumulator,
  clearTuiAccumulator,
} from '../tui-accumulator';
import { clearPromptHashCache, renamePromptHashCacheKeys } from './prompt-dedup';
import { clearResponseHashCache, renameResponseHashCacheKeys } from './response-dedup';
import { renamePromptDedupSkipsBatch } from './prompt-dedup-state';
import { checkForResponse, flushPendingScrapedResponse } from './response-checker';
// Issue #3663: the migration's own entry points into the held-scrape store,
// imported from the store itself rather than through `./response-checker`'s
// re-export (suites that replace the checker by path keep working unchanged).
import {
  hasPendingScrapedResponse,
  listPendingScrapedResponseKeys,
  movePendingScrapedResponses,
  retargetPendingScrapedResponse,
} from './pending-scraped-response';
import { pollerKeyOf, pollerOwnerStorage, snapshotOwnerStorage, type PollerOwner } from './poller-owner';
import { broadcastTerminalSnapshot } from '@/lib/realtime/terminal-broadcast';
import {
  findTerminalSessionRefusal,
  UNREADABLE_TERMINAL_SESSION_ERROR,
} from '@/lib/realtime/terminal-session-ownership';
import { resolveSessionName } from '@/lib/cli-tools/session-name';
import { getOrInitGlobal } from '../global-state';

const logger = createLogger('response-poller');

// ============================================================================
// Constants
// ============================================================================

/**
 * Polling interval in milliseconds (default: 2 seconds)
 */
export const POLLING_INTERVAL = 2000;

/**
 * Maximum polling duration in milliseconds (default: 30 minutes)
 * Previously 5 minutes, which caused silent polling stops for long-running tasks.
 */
export const MAX_POLLING_DURATION = 30 * 60 * 1000;

/**
 * How long a tick may sit inside `checkForResponse()` before a restart stops
 * waiting for it (Issue #2223).
 *
 * Restarts are normally handed to the in-flight tick so the old and new chains
 * never run at once. That queue is only safe while the tick is guaranteed to
 * settle: a `checkForResponse()` that never resolves would otherwise park every
 * later `startPolling()` for that session *forever*, which is a worse failure
 * than the overlap the queue avoids. One tmux capture plus the save path is
 * seconds at the outside, so a minute means the tick is lost, and the restart
 * goes ahead without it.
 */
export const STALLED_TICK_TIMEOUT = 60 * 1000;

// Issue #3374: lives in `./response-poller-constants`, a module that imports
// nothing, so `response-checker-extraction-steps` can read it without entering
// the response-poller-core ⇄ response-checker cycle. Re-exported under the name
// it had here, so no import site has to change.
export { GEMINI_LOADING_INDICATORS } from './response-poller-constants';

// ============================================================================
// Poller State Management
// ============================================================================

/** The session one poller chain polls. */
interface PollTarget {
  worktreeId: string;
  cliToolId: CLIToolType;
  instanceId?: string;
}

/**
 * A restart handed to an in-flight tick's epilogue, and the tick it was handed
 * to (Issue #3705). Only that tick applies it: a tick cut loose past
 * {@link STALLED_TICK_TIMEOUT} that comes back later must not start a restart
 * queued behind the chain that replaced it while that chain's tick is still
 * running.
 */
interface QueuedRestart {
  target: PollTarget;
  behind: PollerOwner;
}

// The ownership token (`PollerOwner`) lives in `./poller-owner` (Issue #3663),
// so the held-scrape store can ask whether its caller still owns a key without
// importing this module.

/**
 * Process-wide poller coordinator (Issue #2223).
 *
 * Reached through `globalThis` for the reason `__terminalSnapshotVersions`
 * (#2220), `__chatTurnProgressState` (#2199) and `__promptDedupSkips` (#1736)
 * are: under `next start` this module is evaluated **twice** — once in the
 * custom server's graph (`server.ts` → `timer-manager` → `sendUserMessage`,
 * and the Auto-Yes poller) and once per Next route bundle (`/send`,
 * `/respond`, `/prompt-response`). Module scope made "the map of active
 * pollers" one map *per graph*, so a poller started by a restored timer and a
 * poller started by the next `/send` were invisible to each other: both ran,
 * both captured the same pane, and both saved the same reply.
 *
 * `activePollers` / `pollingStartTimes` stay plain Maps under the same names
 * because `migrateResponsePollerWorktreeIds` and its tests write into them
 * directly. `owners` / `running` / `pendingRestart` are the part that makes the
 * singleton actually hold, and are internal.
 */
interface PollerCoordinator {
  /** Poller key -> the timer for its next tick (a fired timer while one runs). */
  activePollers: Map<string, NodeJS.Timeout>;
  /** Poller key -> when the current turn's polling began. */
  pollingStartTimes: Map<string, number>;
  /** Poller key -> the chain that currently owns it. */
  owners: Map<string, PollerOwner>;
  /** Poller key -> the tick executing right now, and when it started. */
  running: Map<string, { owner: PollerOwner; since: number }>;
  /** Poller key -> a restart handed to the in-flight tick's epilogue. */
  pendingRestart: Map<string, QueuedRestart>;
  /**
   * Poller key -> the newest chain ever given the key, kept after it stops
   * (Issue #3705). `owners` forgets a chain the moment it stops, so without
   * this a chain started after a stop would not retire the stopped chain's
   * in-flight tick, whose final snapshot would land on the new chain's frames.
   */
  latestOwners: Map<string, PollerOwner>;
  /** Monotonic across every key, so a generation is never reused. */
  generationCounter: number;
  /**
   * Poller keys whose chain stopped itself on a prompt and is waiting for the
   * answer (Issue #2230). The next `startPolling()` for such a key is a resume
   * of the same turn, not a new one, and keeps the response hash.
   */
  pausedOnPrompt: Set<string>;
}

declare global {
  // eslint-disable-next-line no-var
  var __responsePollerCoordinator: PollerCoordinator | undefined;
}

const coordinator: PollerCoordinator =
  getOrInitGlobal('__responsePollerCoordinator', () => ({
    activePollers: new Map<string, NodeJS.Timeout>(),
    pollingStartTimes: new Map<string, number>(),
    owners: new Map<string, PollerOwner>(),
    running: new Map<string, { owner: PollerOwner; since: number }>(),
    pendingRestart: new Map<string, QueuedRestart>(),
    latestOwners: new Map<string, PollerOwner>(),
    generationCounter: 0,
    pausedOnPrompt: new Set<string>(),
  }));

// The coordinator object outlives a module reload (that is the point of putting
// it on `globalThis`), so a field added after the object was first built has to
// be filled in on an object an older evaluation created — `next dev` keeps
// `globalThis` across HMR, and a poller started before the reload would
// otherwise crash the first tick after it.
coordinator.pausedOnPrompt ??= new Set<string>();
coordinator.latestOwners ??= new Map<string, PollerOwner>();

/**
 * Active pollers map: "worktreeId:instanceId" -> NodeJS.Timeout
 *
 * Shared through `globalThis` (see {@link PollerCoordinator}): the Node module
 * cache does **not** give this singleton behaviour, because the module is
 * evaluated once per bundle and `next start` builds more than one bundle that
 * reaches it (Issue #2223).
 *
 * Issue #868: The key is scoped by instanceId so multiple instances of the
 * same CLI tool on one worktree get independent pollers. For the primary
 * instance (instanceId omitted or equal to cliToolId), the key is identical
 * to the legacy "worktreeId:cliToolId" form for backward compatibility.
 *
 * Membership alone does **not** say who owns the chain — a tick that has
 * already fired leaves its timer here while it runs. Code deciding whether to
 * keep polling must compare ownership tokens, not call `.has()`.
 */
export const activePollers = coordinator.activePollers;

/**
 * Polling start times map: "worktreeId:instanceId" -> timestamp
 */
export const pollingStartTimes = coordinator.pollingStartTimes;

/**
 * Generate poller key from worktree ID and agent instance.
 *
 * Issue #868: When instanceId is omitted it defaults to cliToolId (the primary
 * instance), preserving the legacy "worktreeId:cliToolId" key.
 *
 * @param worktreeId - Worktree ID
 * @param cliToolId - CLI tool ID (claude, codex, gemini, ...)
 * @param instanceId - Optional agent instance ID (defaults to cliToolId)
 */
export function getPollerKey(
  worktreeId: string,
  cliToolId: CLIToolType,
  instanceId?: string
): string {
  // Issue #3705: spelled in `./poller-owner`, so the writers that ask whether a
  // tick may still act for this key name it the same way without importing here.
  return pollerKeyOf(worktreeId, cliToolId, instanceId);
}

/** Hand `pollerKey` to a brand-new chain, retiring whichever chain held it. */
function takeOwnership(pollerKey: string): PollerOwner {
  // Issue #3705: the newest chain the key ever had, not only the one holding it
  // now. A chain that was stopped (a route, a migration that displaced it) has
  // left `owners`, but a tick of it may still be in flight, and it has a
  // successor from this moment on.
  const previous = coordinator.owners.get(pollerKey) ?? coordinator.latestOwners.get(pollerKey);
  if (previous) previous.superseded = true;

  const owner: PollerOwner = {
    pollerKey,
    generation: ++coordinator.generationCounter,
    superseded: false,
    stopped: false,
    selfStopped: false,
  };
  coordinator.owners.set(pollerKey, owner);
  coordinator.latestOwners.set(pollerKey, owner);
  return owner;
}

/**
 * The tools whose chain ends the moment a reply is saved (opencode, copilot).
 *
 * `checkForResponse()` stops the poller on exactly two "something was recorded"
 * paths, and they are split by this predicate: a full-screen TUI's chain stops
 * AFTER ITS REPLY, every other tool's chain stops ON A PROMPT and expects
 * `/respond` to start it again. The same two tools are the ones that need the
 * Layer-2 accumulator, so this is the single place the pair is spelled out.
 */
function isFullScreenTui(cliToolId: CLIToolType): boolean {
  return cliToolId === 'opencode' || cliToolId === 'copilot';
}

// ============================================================================
// Polling lifecycle (public API)
// ============================================================================

/**
 * Start polling for CLI tool response
 *
 * Issue #2223: at most one chain per poller key exists in the whole process,
 * and starting one while a tick of the previous chain is still inside
 * `checkForResponse()` does **not** run the two side by side — the restart is
 * handed to that tick's epilogue and applied when it settles.
 *
 * Issue #2230: two different callers reach this function, and they mean two
 * different things. `sendUserMessage` starts a NEW TURN — the previous chain is
 * still ticking over the finished screen, and the restart drops its response
 * hash so an identical reply in the new turn is still recorded (#1268).
 * `/respond`, `/prompt-response` and the Auto-Yes poller RESUME the turn the
 * chain paused on when it recorded a prompt — the chain has already stopped
 * itself, the screen may be exactly the finished turn the prompt was drawn
 * over, and the hash is kept so that screen is not saved a second time. The
 * two are told apart by the state the previous chain left behind
 * ({@link PollerCoordinator.pausedOnPrompt}), not by who is calling.
 *
 * @param worktreeId - Worktree ID
 * @param cliToolId - CLI tool ID (claude, codex, gemini)
 * @param instanceId - Optional agent instance ID (defaults to primary)
 *
 * @example
 * ```typescript
 * startPolling('feature-foo', 'claude');
 * ```
 */
export function startPolling(worktreeId: string, cliToolId: CLIToolType, instanceId?: string): void {
  const pollerKey = getPollerKey(worktreeId, cliToolId, instanceId);
  const target: PollTarget = { worktreeId, cliToolId, instanceId };

  const inFlight = coordinator.running.get(pollerKey);
  if (inFlight) {
    // Whatever happens next, the tick that is mid-flight has lost the key: it
    // must not reschedule itself over the new chain, and its snapshot is of the
    // previous turn.
    inFlight.owner.superseded = true;

    if (Date.now() - inFlight.since < STALLED_TICK_TIMEOUT) {
      coordinator.pendingRestart.set(pollerKey, { target, behind: inFlight.owner });
      return;
    }

    logger.warn('poller:restart-past-stalled-tick', {
      pollerKey,
      generation: inFlight.owner.generation,
      runningForMs: Date.now() - inFlight.since,
    });
    coordinator.running.delete(pollerKey);
  }

  restartChain(pollerKey, target);
}

/**
 * Retire whatever chain holds `pollerKey` and start a fresh one for `target`.
 *
 * Shared by the direct path of {@link startPolling} and the queued restart a
 * tick applies in its epilogue, so both make the same decision about the
 * response hash (Issue #2230): kept when the previous chain paused itself on a
 * prompt and this is the resume, dropped otherwise.
 */
function restartChain(pollerKey: string, target: PollTarget): void {
  const resume = coordinator.pausedOnPrompt.has(pollerKey);
  stopPollingByKey(pollerKey, { resume });
  if (resume) {
    logger.info('poller:resumed-after-prompt', { pollerKey });
  }
  beginPolling(target);
}

/** Seed a fresh polling cycle (start time, TUI accumulator) and schedule its first tick. */
function beginPolling(target: PollTarget): void {
  const pollerKey = getPollerKey(target.worktreeId, target.cliToolId, target.instanceId);

  // Record start time
  coordinator.pollingStartTimes.set(pollerKey, Date.now());

  // Initialize TUI accumulator for full-screen TUI tools (Layer 2 safety net)
  if (isFullScreenTui(target.cliToolId)) {
    initTuiAccumulator(pollerKey);
  }

  // Start polling with setTimeout chain to prevent race conditions
  scheduleNextResponsePoll(target.worktreeId, target.cliToolId, target.instanceId);
}

/**
 * Take over `pollerKey` with a new chain and schedule its first tick.
 *
 * Public because {@link migrateResponsePollerWorktreeIds} restarts a poller
 * under a new worktree ID with it. The chain's own continuation does *not* go
 * through here: it keeps its ownership token, so its generation survives the
 * whole cycle.
 */
export function scheduleNextResponsePoll(
  worktreeId: string,
  cliToolId: CLIToolType,
  instanceId?: string
): void {
  const pollerKey = getPollerKey(worktreeId, cliToolId, instanceId);
  scheduleTick({ worktreeId, cliToolId, instanceId }, takeOwnership(pollerKey));
}

/** Arm the next tick of an existing chain, keeping its ownership token. */
function scheduleTick(target: PollTarget, owner: PollerOwner): void {
  const timerId = setTimeout(() => {
    void runPollTick(target, owner);
  }, POLLING_INTERVAL);

  coordinator.activePollers.set(owner.pollerKey, timerId);
}

/**
 * One poll: check for a response, push a snapshot, and arm the next tick.
 *
 * Every decision after the `await` is made against `owner`, never against the
 * presence of a key in {@link activePollers}. `clearTimeout()` cannot cancel a
 * timer that has already fired, so a tick of a chain that was stopped or
 * superseded while it was awaiting `checkForResponse()` still gets here — and
 * before #2223 it read `activePollers.has()` as "I am still the poller",
 * re-registering its own timer over the live one and leaving that poller's
 * timer running but untracked (Issue #2223).
 */
async function runPollTick(target: PollTarget, owner: PollerOwner): Promise<void> {
  const pollerKey = owner.pollerKey;

  // The timer fired for a chain that has since lost the key. Nothing to do:
  // whoever retired it also armed (or deliberately did not arm) the successor.
  if (owner.superseded || owner.stopped) return;

  coordinator.running.set(pollerKey, { owner, since: Date.now() });

  try {
    // Check if max duration exceeded
    const startTime = coordinator.pollingStartTimes.get(pollerKey);
    if (startTime && Date.now() - startTime > MAX_POLLING_DURATION) {
      stopPollingByKey(pollerKey);
      return;
    }

    // Issue #3334: whose session is it, asked before anything reads it. The
    // chain was started by a send the route had checked, but it keeps reading
    // by NAME: if the session ends mid-poll and another CommandMate server
    // starts one under the same name (#2865), `checkForResponse` would capture
    // that server's pane and save its reply / prompt into this worktree's chat
    // and history, and the push below would show it. Such a tick reads,
    // records and pushes nothing, and the chain ends — the same way
    // `checkForResponse` ends it when the session is not running (or the
    // worktree row is gone), since from this server's side the session it
    // was watching is gone.
    let refusal: string | null;
    try {
      refusal = await findTerminalSessionRefusal(
        target.worktreeId,
        resolveSessionName(target.cliToolId, target.worktreeId, target.instanceId)
      );
    } catch (error: unknown) {
      // Could not tell whose it is: this tick reads nothing, and the chain
      // tries again on the next one rather than ending a turn over a hiccup.
      logger.error('poller:ownership-check-failed', {
        pollerKey,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!owner.superseded && !owner.stopped) {
        scheduleTick(target, owner);
      }
      return;
    }
    if (refusal !== null) {
      if (refusal === UNREADABLE_TERMINAL_SESSION_ERROR) {
        // Issue #5027: as in the catch above, nobody knows whose it is. Ending
        // here would lose the reply of a turn that is still running. Not a
        // warning: the ownership check has already given one for this name.
        logger.debug('poller:session-unconfirmed', { pollerKey, generation: owner.generation });
        if (!owner.superseded && !owner.stopped) {
          scheduleTick(target, owner);
        }
        return;
      }
      logger.warn('poller:session-refused', { pollerKey, generation: owner.generation, refusal });
      // A chain retired while this check was in flight must not stop the one
      // that replaced it (Issue #2223).
      if (!owner.superseded && !owner.stopped) {
        stopPollingByKey(pollerKey);
      }
      return;
    }

    // Check for response
    let recorded = false;
    try {
      // The token rides through `checkForResponse()` (`./poller-owner`), so a
      // `stopPolling()` raised inside a superseded tick can be told apart from
      // one raised by a route, `session-cleanup` or `kill-session` (#2223), and
      // the held-scrape store can turn away a tick that was retired (#3663).
      recorded = await pollerOwnerStorage.run(owner, () =>
        checkForResponse(target.worktreeId, target.cliToolId, target.instanceId)
      );
    } catch (error: unknown) {
      logger.error('error:', { error: error instanceof Error ? error.message : String(error) });
    }

    // Issue #2230: the chain stopped itself inside that call. Now that its
    // verdict is known, decide whether the stop ended the turn or paused it.
    if (owner.selfStopped) {
      settleSelfStop(owner, target, recorded);
    }

    // Issue #1120: push the current terminal snapshot to WS subscribers so the
    // output streams during generation. No-op (and no tmux capture) when nobody
    // is subscribed to the worktree room. Best-effort; polling is the fallback.
    //
    // Issue #2223: skipped once another chain owns the key — a superseded tick
    // would push the previous turn's screen on top of the live one, and its
    // `version` counter would make the client drop the real frame that follows.
    //
    // Issue #3705: and the snapshot carries the owner explicitly
    // (`snapshotOwnerStorage`), because this is only where it starts. Its
    // capture and the writers inside `buildCurrentOutput` resume after awaits,
    // and they ask again then (`maySnapshotPublish`): a successor that took the
    // key in the meantime is not overwritten by the turn that ended.
    if (!owner.superseded) {
      void snapshotOwnerStorage.run(owner, () =>
        broadcastTerminalSnapshot(target.worktreeId, target.cliToolId, target.instanceId)
      );
    }

    // Schedule next poll ONLY after current one completes
    // Guard: only if THIS chain is still the poller for the key (Issue #2223)
    if (!owner.superseded && !owner.stopped) {
      scheduleTick(target, owner);
    }
  } finally {
    if (coordinator.running.get(pollerKey)?.owner === owner) {
      coordinator.running.delete(pollerKey);
    }

    // Apply a restart that arrived while this tick was in flight. Doing it here
    // rather than in startPolling() is what keeps the old and new chains from
    // polling the same pane at the same time.
    //
    // Issue #3705: only the restart handed to THIS tick. One queued behind a
    // later chain's tick belongs to that tick: applied here, by a tick that was
    // cut loose past STALLED_TICK_TIMEOUT and came back, it would stop the chain
    // whose tick is still running and start the next one beside it.
    const pending = coordinator.pendingRestart.get(pollerKey);
    if (pending && pending.behind === owner) {
      coordinator.pendingRestart.delete(pollerKey);
      restartChain(pollerKey, pending.target);
    }
  }
}

/**
 * Finish a stop that `checkForResponse()` raised from inside its own tick
 * (Issue #2230).
 *
 * `checkForResponse()` ends its chain on four paths, and `stopPollingByKey()`
 * cannot tell them apart while the call is still on the stack — so it leaves
 * the response hash alone and this runs once the verdict is in:
 *
 * - **recorded, not a full-screen TUI** — the prompt path. The turn is NOT
 *   over: the agent is waiting for an answer, and the screen under the dialog
 *   is very often the previous reply, already saved. The hash stays and the
 *   key is marked paused, so the `/respond` (or Auto-Yes) restart that follows
 *   resumes the cycle instead of opening one over the same screen. Measured
 *   live on 2026-09-01: claude drew `Teach auto mode about your environment?`
 *   AFTER a finished turn, and answering it re-saved the reply.
 * - **recorded, full-screen TUI** — the reply itself was just saved and the
 *   chain is done. The cycle ends here exactly as before.
 * - **nothing recorded** — worktree gone or session not running. There is no
 *   turn left to protect, and a hash kept here would suppress the first reply
 *   of the session that replaces it.
 *
 * The prompt hash is NOT kept in any of these. If the answer did not take and
 * the same dialog is still up on the first resumed tick, the operator has to
 * get a new card rather than silence.
 */
function settleSelfStop(owner: PollerOwner, target: PollTarget, recorded: boolean): void {
  if (recorded && !isFullScreenTui(target.cliToolId)) {
    coordinator.pausedOnPrompt.add(owner.pollerKey);
    logger.info('poller:paused-on-prompt', {
      pollerKey: owner.pollerKey,
      generation: owner.generation,
    });
    return;
  }
  clearResponseHashCache(owner.pollerKey);
}

/**
 * Stop the poller identified by an already-computed poller key.
 * Shared by stopPolling() and stopAllPolling() so cleanup logic stays in one place.
 *
 * Issue #2230: this is where the per-turn dedup caches end, and the response
 * hash is the one whose ending has to be timed. It is dropped here for an
 * explicit stop (a route, `session-cleanup`, `kill-session`, the 30-minute
 * budget) and for the restart that opens a new turn. It is **kept** in two
 * cases: `resume` — the restart is picking up a chain that paused itself on a
 * prompt — and a stop raised by the chain's own tick, whose meaning is settled
 * by {@link settleSelfStop} once `checkForResponse()` has returned. The prompt
 * hash and the TUI accumulator are dropped unconditionally, as before.
 *
 * @param pollerKey - Poller key ("worktreeId:instanceId")
 * @param options.resume - This stop precedes a restart of a paused chain.
 */
function stopPollingByKey(pollerKey: string, options: { resume?: boolean } = {}): void {
  // Issue #2223: a tick that has been superseded still runs to completion, and
  // `checkForResponse()` ends the turn with `stopPolling()` on four paths
  // (worktree gone, session not running, prompt detected, TUI reply saved).
  // Honouring that verdict would kill the chain that replaced it — the old
  // tick is describing a turn that is already over.
  const caller = pollerOwnerStorage.getStore();
  if (caller && caller.pollerKey === pollerKey && (caller.superseded || caller.stopped)) {
    logger.info('poller:stale-stop-ignored', {
      pollerKey,
      generation: caller.generation,
    });
    return;
  }

  // Issue #2436: a scraped reply this cycle decided to HOLD — because the
  // agent's transcript had not closed the turn yet — is confirmed here, before
  // anything that keys it is dropped. Every way a cycle ends comes through this
  // function: an explicit stop, `checkForResponse` finding the session gone,
  // `MAX_POLLING_DURATION`, and the restart that opens the next turn. A hold
  // that outlived its cycle would be a reply nobody ever writes, which is worse
  // than the duplicate row the hold is trading against.
  //
  // Ahead of `clearResponseHashCache` below, and that ordering is the whole
  // reason the held reply does not live in `./response-dedup` beside the hash:
  // it would be cleared by the same call that has to write it.
  //
  // `resume` is the one exception, and for the same reason the response hash
  // survives it: the cycle is not ending, it is being picked up where a prompt
  // paused it, and the turn the hold belongs to is still the current one. The
  // hold stays bounded regardless — the first tick of the resumed chain runs
  // `settleExpiredPendingScrapedResponse`, and by then the deadline has almost
  // certainly passed.
  if (!options.resume) flushPendingScrapedResponse(pollerKey, 'poller-stopped');

  const owner = coordinator.owners.get(pollerKey);
  // The live owner stopping itself from inside its own tick. Identity, not key
  // equality: a stale generation with the same key was turned away above.
  const selfStop = owner !== undefined && caller === owner;
  if (owner) {
    owner.stopped = true;
    owner.selfStopped = selfStop;
    coordinator.owners.delete(pollerKey);
  }
  // A restart queued behind an in-flight tick is cancelled by an explicit stop:
  // "start then stop" must leave the session stopped.
  coordinator.pendingRestart.delete(pollerKey);
  // Whatever this stop is, the pause it may be ending is over: a resume consumes
  // it, an explicit stop cancels it.
  coordinator.pausedOnPrompt.delete(pollerKey);

  const timerId = coordinator.activePollers.get(pollerKey);

  if (timerId) {
    clearTimeout(timerId);
    coordinator.activePollers.delete(pollerKey);
    coordinator.pollingStartTimes.delete(pollerKey);
  }

  // Clean up TUI accumulator if present
  clearTuiAccumulator(pollerKey);

  // Issue #565: Clear prompt hash cache to prevent stale dedup state
  clearPromptHashCache(pollerKey);

  // Issue #1268: Clear response hash cache too, so the next turn can save a
  // response even when its content is identical to the previous turn's.
  //
  // Issue #2230: unless this turn is not actually over. A self-stop is settled
  // by the tick once its verdict is known; a resume is continuing a paused turn.
  if (!selfStop && !options.resume) {
    clearResponseHashCache(pollerKey);
  }
}

/**
 * Stop polling for a worktree and CLI tool / instance combination
 *
 * @param worktreeId - Worktree ID
 * @param cliToolId - CLI tool ID (claude, codex, gemini)
 * @param instanceId - Optional agent instance ID (defaults to primary)
 *
 * @example
 * ```typescript
 * stopPolling('feature-foo', 'claude');
 * ```
 */
export function stopPolling(worktreeId: string, cliToolId: CLIToolType, instanceId?: string): void {
  stopPollingByKey(getPollerKey(worktreeId, cliToolId, instanceId));
}

/**
 * Stop all active pollers
 * Used for cleanup on server shutdown
 */
export function stopAllPolling(): void {
  const keys = new Set([
    ...Array.from(coordinator.activePollers.keys()),
    ...Array.from(coordinator.owners.keys()),
    // Issue #2230: a paused chain has no timer and no owner, but it is still
    // holding a response hash for the turn it paused on.
    ...Array.from(coordinator.pausedOnPrompt),
  ]);
  for (const pollerKey of keys) {
    stopPollingByKey(pollerKey);
  }
  coordinator.pendingRestart.clear();
  coordinator.pausedOnPrompt.clear();
}

/**
 * Get list of active pollers
 *
 * @returns Array of worktree IDs currently being polled
 */
export function getActivePollers(): string[] {
  return Array.from(coordinator.activePollers.keys());
}

// ============================================================================
// Worktree ID migration (Issue #1621 Phase 3)
// ============================================================================

/** One response poller that moved from one worktree ID to another. */
export interface MigratedPollerKey {
  /** Poller key the poller used to run under */
  oldKey: string;
  /** Poller key it runs under now */
  newKey: string;
  /** Worktree ID after the move */
  newWorktreeId: string;
  /** CLI tool being polled */
  cliToolId: CLIToolType;
  /** Agent instance being polled (equals cliToolId for the primary) */
  instanceId: string;
}

/** Split a poller key into its worktree and instance halves. */
function splitPollerKey(pollerKey: string): { worktreeId: string; instanceId: string } | null {
  const separatorIndex = pollerKey.indexOf(':');
  // A worktree ID never contains ':' (isValidWorktreeId), so the first one is
  // always the boundary.
  if (separatorIndex <= 0 || separatorIndex === pollerKey.length - 1) return null;
  return {
    worktreeId: pollerKey.slice(0, separatorIndex),
    instanceId: pollerKey.slice(separatorIndex + 1),
  };
}

/** A poller the migration could not resolve, and the ID it was moving to. */
interface AbandonedPoller {
  pollerKey: string;
  newWorktreeId: string;
}

/** A key that changes hands in the migration (paused chains, held scrapes). */
interface KeyMove {
  oldKey: string;
  newKey: string;
}

/** Old worktree ID -> new worktree ID, skipping empty and no-op pairs. */
function collectRenameTargets(
  renames: ReadonlyArray<{ oldId: string; newId: string }>
): Map<string, string> {
  const targets = new Map<string, string>();
  for (const { oldId, newId } of renames) {
    if (!oldId || !newId || oldId === newId) continue;
    targets.set(oldId, newId);
  }
  return targets;
}

/** Sort every running poller under a renamed ID into a move or an abandoned stop. */
function planRunningPollerMoves(
  targets: ReadonlyMap<string, string>,
  resolveCliToolId: (worktreeId: string, instanceId: string) => CLIToolType | null
): { moves: MigratedPollerKey[]; abandoned: AbandonedPoller[] } {
  const moves: MigratedPollerKey[] = [];
  const abandoned: AbandonedPoller[] = [];

  for (const pollerKey of Array.from(activePollers.keys())) {
    const parts = splitPollerKey(pollerKey);
    if (!parts) continue;
    const newWorktreeId = targets.get(parts.worktreeId);
    if (!newWorktreeId) continue;

    const cliToolId = resolveCliToolId(parts.worktreeId, parts.instanceId);
    if (!cliToolId) {
      abandoned.push({ pollerKey, newWorktreeId });
      continue;
    }

    moves.push({
      oldKey: pollerKey,
      newKey: getPollerKey(newWorktreeId, cliToolId, parts.instanceId),
      newWorktreeId,
      cliToolId,
      instanceId: parts.instanceId,
    });
  }
  return { moves, abandoned };
}

/** Phase 1 of the migration for the moved pollers (see the caller). */
function liftMovedPollers(
  moves: ReadonlyArray<MigratedPollerKey>,
  carried: Map<string, { startedAt: number | undefined }>
): void {
  for (const move of moves) {
    const timerId = activePollers.get(move.oldKey);
    if (timerId) clearTimeout(timerId);
    activePollers.delete(move.oldKey);

    // Issue #2223: retire the ownership token as well. A tick that is inside
    // `checkForResponse()` right now cannot be cancelled by `clearTimeout`, and
    // without this it would resume, find its key gone and — before #2223 —
    // still be able to act on the old worktree ID. Marked superseded rather
    // than merely stopped: Phase 2 below arms a replacement chain, so the old
    // tick's snapshot would land on top of the new one's.
    const retired = coordinator.owners.get(move.oldKey);
    if (retired) {
      retired.superseded = true;
      retired.stopped = true;
      coordinator.owners.delete(move.oldKey);
    }
    coordinator.pendingRestart.delete(move.oldKey);

    carried.set(move.newKey, { startedAt: pollingStartTimes.get(move.oldKey) });
    pollingStartTimes.delete(move.oldKey);

    clearTuiAccumulator(move.oldKey);
  }
}

/** The paused chains under a renamed ID, keyed old -> new (see the caller). */
function collectPausedMoves(targets: ReadonlyMap<string, string>): KeyMove[] {
  const pausedMoves: KeyMove[] = [];
  for (const pollerKey of Array.from(coordinator.pausedOnPrompt)) {
    const parts = splitPollerKey(pollerKey);
    if (!parts) continue;
    const newWorktreeId = targets.get(parts.worktreeId);
    if (!newWorktreeId) continue;
    pausedMoves.push({ oldKey: pollerKey, newKey: `${newWorktreeId}:${parts.instanceId}` });
  }
  return pausedMoves;
}

/** The held scrapes under a renamed ID, keyed old -> new (see the caller). */
function collectPendingMoves(
  targets: ReadonlyMap<string, string>,
  abandonedKeys: ReadonlySet<string>
): Array<KeyMove & { newWorktreeId: string }> {
  const pendingMoves: Array<KeyMove & { newWorktreeId: string }> = [];
  for (const pollerKey of listPendingScrapedResponseKeys()) {
    if (abandonedKeys.has(pollerKey)) continue;
    const parts = splitPollerKey(pollerKey);
    if (!parts) continue;
    const newWorktreeId = targets.get(parts.worktreeId);
    if (!newWorktreeId) continue;
    pendingMoves.push({ oldKey: pollerKey, newKey: `${newWorktreeId}:${parts.instanceId}`, newWorktreeId });
  }
  return pendingMoves;
}

/** Stop the chains on destinations that no source vacates (see the caller). */
function stopDisplacedPollers(
  moves: ReadonlyArray<KeyMove>,
  pausedMoves: ReadonlyArray<KeyMove>,
  pendingMoves: ReadonlyArray<KeyMove>,
  abandonedKeys: ReadonlySet<string>
): void {
  const vacated = new Set([
    ...moves.map((move) => move.oldKey),
    ...pausedMoves.map((move) => move.oldKey),
    ...pendingMoves.map((move) => move.oldKey),
  ]);
  // A held scrape moved on its own (no chain, no pause) changes the key's
  // owner just the same, so its destination is handled alike (#3663 review).
  const occupied = new Set([
    ...moves.map((move) => move.newKey),
    ...pausedMoves.map((move) => move.newKey),
    ...pendingMoves.map((move) => move.newKey),
  ]);
  for (const pollerKey of occupied) {
    if (vacated.has(pollerKey) || abandonedKeys.has(pollerKey)) continue;
    const held =
      coordinator.owners.has(pollerKey) ||
      activePollers.has(pollerKey) ||
      coordinator.pausedOnPrompt.has(pollerKey) ||
      hasPendingScrapedResponse(pollerKey);
    if (!held) continue;
    stopPollingByKey(pollerKey);
    logger.warn('poller:migrate-displaced', { pollerKey });
  }
}

/** Phase 2 of the migration: restart each moved poller (see the caller). */
function restartMovedPollers(
  moves: ReadonlyArray<MigratedPollerKey>,
  carried: ReadonlyMap<string, { startedAt: number | undefined }>
): void {
  for (const move of moves) {
    const startedAt = carried.get(move.newKey)?.startedAt;
    pollingStartTimes.set(move.newKey, startedAt ?? Date.now());
    if (isFullScreenTui(move.cliToolId)) {
      initTuiAccumulator(move.newKey);
    }
    scheduleNextResponsePoll(move.newWorktreeId, move.cliToolId, move.instanceId);
  }
}

/**
 * Move every running response poller from a renamed worktree ID to the new one
 * (Issue #1621 Phase 3).
 *
 * Re-keying the maps alone is **not** enough, and this is the subtle part: the
 * `setTimeout` chain in {@link scheduleNextResponsePoll} closes over
 * `worktreeId` and recomputes its key on every tick. A poller left running
 * would go on capturing `mcbd-<cli>-<OLD id>` (a session that no longer exists
 * after the rename), writing its messages against an ID no row carries, and
 * re-registering the old key the moment it fired. So each poller is torn down
 * and restarted under the new ID — ownership token included (Issue #2223), so a
 * tick already inside `checkForResponse()` cannot come back and act on the old
 * ID — with everything that represents *progress* carried across:
 *
 * - `pollingStartTimes`, so MAX_POLLING_DURATION still measures from when the
 *   turn actually began rather than restarting the 30-minute budget;
 * - the prompt and response dedup hashes, so the screen currently on display is
 *   not saved a second time as a new message, together with the prompt-skip
 *   tally that explains those suppressions to `capture --json` (Issue #1695).
 *
 * The TUI accumulator (opencode / copilot only) is re-initialised empty at the
 * new key instead of carried over: `tui-accumulator.ts` exposes no way to write
 * a buffer back, and it is outside this Issue's allowed scope. The cost is that
 * one in-flight TUI response may be truncated at the rename boundary; the next
 * turn accumulates normally.
 *
 * Takes the whole batch because IDs can swap (A→B, B→A) or chain (A→B→C):
 * every source key is removed before any destination key is written. That
 * includes the dedup state (Issue #3553) — of running pollers and paused chains
 * alike — which is lifted off every source key in one pass and only then
 * written, so a pair handled early cannot overwrite a source handled later.
 *
 * Issue #3663: the held scrapes (#2436) move too, by the same lift-then-place
 * rule, keeping everything but their worktree ID, which becomes the new one.
 * Every chain whose key changes hands is retired (`stopped`), so a tick still
 * awaiting the transcript reader cannot come back and hold, drop or write
 * under it: the moved chains' old owners, and a chain already running on a
 * destination key that no source vacates — that one is stopped like any
 * other, which writes its held scrape under the ID it carries before the moved
 * one arrives. A chain that cannot be resolved has its held scrape written
 * under the NEW ID: the old one is gone from the table, and a row for it fails
 * the foreign key and is lost. A chain with a tick running at the moment of
 * the migration does not hand its response hash on (see the dedup move below).
 *
 * @param renames - Worktree ID pairs being applied
 * @param resolveCliToolId - Maps a poller's (worktree, instance) back to its CLI
 *   tool, which the poller key does not encode for alias instances. Callers pass
 *   a roster-backed lookup; returning null skips that poller (it is stopped
 *   rather than left pointing at a dead ID).
 * @returns One entry per poller that was moved
 */
export function migrateResponsePollerWorktreeIds(
  renames: ReadonlyArray<{ oldId: string; newId: string }>,
  resolveCliToolId: (worktreeId: string, instanceId: string) => CLIToolType | null
): MigratedPollerKey[] {
  const targets = collectRenameTargets(renames);
  if (targets.size === 0) return [];

  const { moves, abandoned } = planRunningPollerMoves(targets, resolveCliToolId);

  // Phase 1: stop every affected timer and lift the state off the old keys.
  // Done for the whole batch before any write so a swap cannot self-collide.
  const carried = new Map<string, { startedAt: number | undefined }>();
  // Issue #3663: the moves whose chain has a tick running right now — read
  // before anything below touches the coordinator. See the response hash below.
  // The chain that holds the key now, not merely some tick under the key: a
  // chain retired earlier leaves its `running` entry until its own tick
  // returns (the epilogue removes it by owner), and the chain that replaced it
  // may not have started a tick yet.
  const midTick = moves.filter((move) => {
    const inFlight = coordinator.running.get(move.oldKey);
    return inFlight !== undefined && inFlight.owner === coordinator.owners.get(move.oldKey);
  });
  liftMovedPollers(moves, carried);

  // Stop the abandoned pollers before any dedup state is written: the stop
  // clears every cache under its key, and that key can be the destination of
  // another move in this batch (A:x paused → B:x while B:x is abandoned).
  // Stopped afterwards, it erased the state that had just arrived (#3553).
  // An abandoned key is never a move source, so nothing still to be moved is
  // lost here; and the paused chains are collected after it, as before, so a
  // pause the stop ends is not carried.
  //
  // Issue #3663: its held scrape is pointed at the new ID first, so the stop
  // writes it there — the old ID is no longer in the table.
  for (const { pollerKey, newWorktreeId } of abandoned) {
    retargetPendingScrapedResponse(pollerKey, newWorktreeId);
    stopPollingByKey(pollerKey);
    logger.warn('poller:migrate-abandoned', { pollerKey });
  }
  const abandonedKeys = new Set(abandoned.map(({ pollerKey }) => pollerKey));

  // Issue #2230: a chain paused on a prompt has no timer, so the loops here
  // never see it — but it is holding the response hash for the turn it paused
  // on, and `/respond` will resume it under the NEW ID. Move the hash and the
  // pause mark with it; the chain itself stays paused until that resume.
  const pausedMoves = collectPausedMoves(targets);

  // Issue #3663: every held scrape under a renamed worktree ID moves — a
  // running chain's, a paused chain's, and one whose chain is already gone.
  // The abandoned ones were written above and are no longer held.
  const pendingMoves = collectPendingMoves(targets, abandonedKeys);

  // Issue #3663: a destination a chain (running or paused) moves onto, that no
  // source of this batch vacates, may already be held by another chain — B:x
  // running while A:x moves to B:x. That chain loses the key, so it is stopped
  // here like any other stop: its held scrape is written under the ID it
  // carries (the current one), its owner is retired so its in-flight tick can
  // no longer hold or drop anything, and its caches are cleared before the
  // moved state is written. A destination nothing is on is left alone, and so
  // is every other instance of the destination worktree.
  stopDisplacedPollers(moves, pausedMoves, pendingMoves, abandonedKeys);

  // Issue #3553: the dedup state of the whole batch moves in one call per map
  // family, each lifting every source before writing any destination. Re-keyed
  // pair by pair, a swap left A with its own state and B empty.
  //
  // Issue #3663: except the response hash of a chain whose tick is running.
  // That tick may have registered the hash of a reply it has not yet saved or
  // held — it is awaiting the transcript reader, and the hold it comes back
  // with is refused (its owner is retired above). Handed on, the hash would
  // make the successor skip a reply nobody wrote. Dropped, the successor judges
  // the screen itself and holds or saves it. The price, taken knowingly: a
  // reply that tick HAD already saved may be saved once more by the successor
  // — a duplicate row rather than a lost one, the trade #2436 makes. Deciding
  // here, once, replaces marking the hash and taking it back later, whose
  // lifetime every later move, resume and restart would have to carry.
  // The prompt hash and the prompt-skip tally move as before.
  // Dropped on the source key only, before the batch moves: the destination is
  // left as the batch leaves it, so what another source of a many-to-one move
  // brings there (a chain that saved its reply and is waiting) still stands.
  for (const move of midTick) clearResponseHashCache(move.oldKey);
  renamePromptHashCacheKeys(moves);
  renameResponseHashCacheKeys([...moves, ...pausedMoves]);
  movePendingScrapedResponses(pendingMoves);
  // Issue #1695: the prompt hash moved above, so the guard keeps suppressing
  // the prompt on screen under the new ID. Its tally has to move with it, or
  // `capture --json` reports zero skips for a session that is still skipping.
  // Old worktree ID comes back out of the key being left.
  renamePromptDedupSkipsBatch(
    moves.flatMap((move) => {
      const movedFrom = splitPollerKey(move.oldKey);
      return movedFrom
        ? [{
            oldWorktreeId: movedFrom.worktreeId,
            newWorktreeId: move.newWorktreeId,
            cliToolId: move.cliToolId,
            instanceId: move.instanceId,
          }]
        : [];
    })
  );

  // Phase 2: restart each poller under its new identity.
  restartMovedPollers(moves, carried);

  // Issue #2230: the pause marks of the chains collected above follow their
  // hashes (moved with the batch). All removed before any is added, for the
  // same swap reason.
  for (const move of pausedMoves) coordinator.pausedOnPrompt.delete(move.oldKey);
  for (const move of pausedMoves) coordinator.pausedOnPrompt.add(move.newKey);

  return moves;
}
