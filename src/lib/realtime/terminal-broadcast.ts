/**
 * Server-side realtime broadcasters for terminal output and session status.
 * Issue #1120.
 *
 * `broadcastTerminalSnapshot` is invoked from the response poller tick while a
 * session is generating, pushing the same payload the `/current-output` route
 * would return to every subscriber of the worktree room. A monotonic `version`
 * per (worktreeId, cliToolId, instanceId) lets clients drop out-of-order frames
 * (stale-response parity with the polling guard). The tmux capture is skipped
 * entirely when the room has no subscribers.
 */

import { broadcast, hasRoomSubscribers } from '@/lib/ws-server';
import { getDbInstance } from '@/lib/db/db-instance';
import { buildCurrentOutput } from '@/lib/session/current-output-builder';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { createLogger } from '@/lib/logger';
import { CLIToolManager } from '@/lib/cli-tools/manager';
import { getOrInitGlobal } from '../global-state';
import { findTerminalSessionRefusal } from './terminal-session-ownership';
import { RetiredSnapshotError, maySnapshotPublish } from '@/lib/polling/poller-owner';
import { isSessionStateUnreadableError } from '@/lib/session/session-state-unreadable';

const logger = createLogger('terminal-broadcast');

/**
 * Reached through `globalThis` because #2220 made this counter reachable from
 * more than one module instance.
 *
 * Before the publisher bridge only the custom server's copy of this module ever
 * produced a frame that arrived, so a per-bundle counter was per-process by
 * accident. Now a route bundle's `broadcastTerminalSnapshotAfterInteraction`
 * really does reach a socket — and a second counter starting again at 1 would
 * be read by the client's stale-frame guard as an out-of-order frame and
 * dropped, leaving the pane on the pre-action screen. The sequence has to be
 * one sequence per (worktreeId, cliToolId, instanceId) for the whole process,
 * the way `__chatTurnProgressState` already is (#2199).
 */
declare global {
  // eslint-disable-next-line no-var
  var __terminalSnapshotVersions: Map<string, number> | undefined;
}

const versionCounters = getOrInitGlobal('__terminalSnapshotVersions', () => new Map<string, number>());

export const INTERACTION_SNAPSHOT_RETRY_DELAYS_MS = [100, 250, 500, 750] as const;

function nextVersion(key: string): number {
  const version = (versionCounters.get(key) ?? 0) + 1;
  versionCounters.set(key, version);
  return version;
}

/**
 * Capture the current terminal output for a session and push it to the worktree
 * room. Best-effort: any failure is swallowed (HTTP polling remains the
 * fallback). No-op when the room has no subscribers.
 */
export async function broadcastTerminalSnapshot(
  worktreeId: string,
  cliToolId: CLIToolType,
  instanceId?: string,
): Promise<void> {
  if (!hasRoomSubscribers(worktreeId)) return;

  try {
    if (!(await isPushableSession(worktreeId, cliToolId, instanceId))) return;
    // Issue #3705: the response poller starts this snapshot inside its tick's
    // owner (`snapshotOwnerStorage`) and the question is asked again after each
    // `await`: a successor that took the key meanwhile is not overwritten by
    // the turn that ended, and its `version` is not spent on it. Outside a
    // poller tick, always yes.
    if (!maySnapshotPublish()) throw new RetiredSnapshotError();
    const db = getDbInstance();
    const payload = await buildCurrentOutput(db, worktreeId, cliToolId, instanceId);
    if (!maySnapshotPublish()) throw new RetiredSnapshotError();
    emitTerminalSnapshot(worktreeId, cliToolId, payload, instanceId);
  } catch (error) {
    if (error instanceof RetiredSnapshotError) {
      logger.info('terminal-snapshot:retired', { worktreeId, cliToolId, instanceId });
      return;
    }
    // Issue #5027: nothing was read, so the tabs keep the screen they have.
    if (isSessionStateUnreadableError(error)) {
      logger.info('terminal-snapshot:unreadable', { worktreeId, cliToolId, instanceId });
      return;
    }
    logger.error('terminal-snapshot:failed', {
      worktreeId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function snapshotFingerprint(payload: Awaited<ReturnType<typeof buildCurrentOutput>>): string {
  return JSON.stringify([
    payload.fullOutput ?? '',
    payload.isRunning,
    // Issue #2240: part of the frame since the snapshot started carrying it, so
    // a redraw whose only change is the verdict (`waiting` -> `running` on an
    // answered dialog, say) is still published. Leaving it out would put the
    // field back in the position this issue took it out of — present on the
    // wire, but not deliverable by the path that actually feeds a live turn.
    payload.sessionStatus,
    payload.thinking ?? false,
    payload.isPromptWaiting ?? false,
    // Issue #2887: so a redraw whose only change is this verdict (a dialog's
    // answerability flipping between `#2870`'s judgement calls) still reaches
    // the push, the same reason `sessionStatus` and the two dismiss-panel
    // fields above are here.
    payload.promptAnswerable ?? null,
    // Issue #3397: so "Auto-Yes sent Enter" (and its `no-effect` follow-up)
    // reaches the push even when the frame did not change.
    payload.autoYes?.lastEnterFallback ?? null,
    // Issue #3821: so a decision that changed on a screen that did not
    // (`answering` -> `withheld` on the next tick, say) reaches the push, and
    // the answer panel opens without waiting for the HTTP poll. State and
    // reason only: `observedAt` moves on every build. And the confirmation it
    // is about, so a decision moved to another approval target is pushed too.
    payload.autoYesDecision?.state ?? null,
    payload.autoYesDecision?.reason ?? null,
    payload.autoYesDecision?.confirmation ?? null,
    // Issue #3863: so a mode change on a screen that did not change reaches the
    // push too (the answer mode decides whether a question waits for a human).
    payload.autoYesAnswerMode ?? null,
    payload.isSelectionListActive ?? false,
    payload.isPagerActive ?? false,
    // Issue #2369: in the fingerprint for the same reason `sessionStatus` is —
    // a redraw whose only change is "the /usage panel closed" has to reach the
    // client, or the Esc card outlives the panel it dismisses.
    payload.isDismissablePanelActive ?? false,
    payload.isUnclassifiedActive ?? false,
    // Issue #3179: the launch ending is a change the client has to see even
    // when the frame and every flag above are unchanged.
    payload.startingSince ?? null,
  ]);
}

/**
 * Whether the session under this (worktree, tool, instance)'s name may be read
 * and pushed now (Issue #3334).
 *
 * `buildCurrentOutput` finds the session by name. The poller that drives this
 * push was started by a send the route had checked, but it keeps ticking by
 * name: if the session ends mid-poll and another CommandMate server starts one
 * under the same name (#2865), the next tick would capture that server's pane
 * and push it to this server's tabs. Asked before every capture, with the same
 * check the WebSocket terminal uses; a refused session is not read and nothing
 * is pushed — the HTTP poll (which answers 409, or 503 when the owner could not
 * be asked, Issue #5027) says what happened.
 */
async function isPushableSession(
  worktreeId: string,
  cliToolId: CLIToolType,
  instanceId?: string,
): Promise<boolean> {
  const sessionName = CLIToolManager.getInstance().getTool(cliToolId).getSessionName(worktreeId, instanceId);
  const refusal = await findTerminalSessionRefusal(worktreeId, sessionName);
  if (refusal === null) return true;
  logger.info('terminal-snapshot:refused', { worktreeId, cliToolId, instanceId, refusal });
  return false;
}

/** `null` when the session may not be read now ({@link isPushableSession}). */
async function captureFreshPayload(
  worktreeId: string,
  cliToolId: CLIToolType,
  instanceId?: string,
): Promise<Awaited<ReturnType<typeof buildCurrentOutput>> | null> {
  if (!(await isPushableSession(worktreeId, cliToolId, instanceId))) return null;
  return buildCurrentOutput(getDbInstance(), worktreeId, cliToolId, instanceId, undefined, { freshCapture: true });
}

function emitTerminalSnapshot(
  worktreeId: string,
  cliToolId: CLIToolType,
  payload: Awaited<ReturnType<typeof buildCurrentOutput>>,
  instanceId?: string,
): void {
  const resolvedInstanceId = instanceId ?? cliToolId;
  const key = `${worktreeId}:${cliToolId}:${resolvedInstanceId}`;
  broadcast(worktreeId, {
    type: 'terminal_snapshot',
    worktreeId,
    cliToolId,
    instanceId: resolvedInstanceId,
    output: payload.fullOutput ?? '',
    isRunning: payload.isRunning,
    // Issue #2240: straight through, so push and poll answer the same question
    // with the same value. `/current-output` returns this very payload, so the
    // two paths differ only in transport. Not `?? something` — the builder
    // types it as a required `string` and publishes `'idle'` for a session that
    // is not running, so there is no absent case to invent a default for.
    sessionStatus: payload.sessionStatus,
    thinking: payload.thinking ?? false,
    isPromptWaiting: payload.isPromptWaiting ?? false,
    promptData: payload.promptData ?? null,
    // Issue #2887: straight through, unlike its neighbours above — not
    // `?? false`. `buildCurrentOutput` publishes this only when it judged the
    // prompt (#2870), and `undefined` here means "no verdict", which
    // `JSON.stringify` (in `broadcast`) already drops from the wire on its own.
    // Defaulting it would turn "not judged" into a judgement.
    promptAnswerable: payload.promptAnswerable,
    // Issue #3397: straight through, like `promptAnswerable` — undefined (and so
    // off the wire) when the payload carries no `autoYes`.
    autoYesEnterFallback: payload.autoYes?.lastEnterFallback,
    // Issue #3821: straight through as well — absent when the session is not
    // running (the payload carries none then).
    autoYesDecision: payload.autoYesDecision,
    // Issue #3863: straight through — the key is absent while Auto-Yes is off.
    ...(payload.autoYesAnswerMode !== undefined ? { autoYesAnswerMode: payload.autoYesAnswerMode } : {}),
    isSelectionListActive: payload.isSelectionListActive ?? false,
    isPagerActive: payload.isPagerActive ?? false,
    isDismissablePanelActive: payload.isDismissablePanelActive ?? false,
    isUnclassifiedActive: payload.isUnclassifiedActive ?? false,
    // Issue #3179: so the push and the poll agree on "still starting".
    startingSince: payload.startingSince ?? null,
    version: nextVersion(key),
  });
}

/**
 * Push an immediate fresh frame after an interactive key/answer, then watch for
 * one bounded redraw. The second push is emitted only when the frame actually
 * changes, so slow TUI repaint does not leave clients on the pre-action frame.
 */
export async function broadcastTerminalSnapshotAfterInteraction(
  worktreeId: string,
  cliToolId: CLIToolType,
  instanceId?: string,
  retryDelaysMs: readonly number[] = INTERACTION_SNAPSHOT_RETRY_DELAYS_MS,
): Promise<void> {
  if (!hasRoomSubscribers(worktreeId)) return;

  try {
    const initialPayload = await captureFreshPayload(worktreeId, cliToolId, instanceId);
    if (initialPayload === null) return;
    const initialFingerprint = snapshotFingerprint(initialPayload);
    emitTerminalSnapshot(worktreeId, cliToolId, initialPayload, instanceId);

    for (const delayMs of retryDelaysMs) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      const payload = await captureFreshPayload(worktreeId, cliToolId, instanceId);
      if (payload === null) return;
      if (snapshotFingerprint(payload) !== initialFingerprint) {
        emitTerminalSnapshot(worktreeId, cliToolId, payload, instanceId);
        return;
      }
    }
  } catch (error) {
    // Issue #5027: nothing was read, so the tabs keep the screen they have.
    if (isSessionStateUnreadableError(error)) {
      logger.info('terminal-snapshot:unreadable', { worktreeId, cliToolId, instanceId });
      return;
    }
    logger.error('terminal-snapshot:interaction-refresh-failed', {
      worktreeId,
      cliToolId,
      instanceId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Push a session running/stopped transition to the worktree room so sidebar
 * status dots update immediately instead of waiting for the next status poll.
 */
export function broadcastSessionStatus(
  worktreeId: string,
  isRunning: boolean,
  opts?: { cliTool?: string | null; instance?: string | null },
): void {
  broadcast(worktreeId, {
    type: 'session_status_changed',
    worktreeId,
    isRunning,
    cliTool: opts?.cliTool ?? null,
    instance: opts?.instance ?? null,
  });
}

/** Test helper: reset the per-session version counters. */
export function __resetTerminalBroadcastState(): void {
  versionCounters.clear();
}
