/**
 * useWorktreesCache - Shared worktree list cache hook.
 *
 * Issue #600: UX refresh - single source of truth for worktree list [DR3-004]
 * Issue #608: Add adaptive polling for real-time sidebar status sync
 * Issue #1788: waiting edges arrive by push and are applied here. The polling
 *   cadences below are UNCHANGED and remain the fallback — a client with no
 *   WebSocket still learns about a wait exactly as fast as it did before.
 * Issue #2059: a failed load is no longer silent or unrecoverable — it is
 *   logged, guarded against HTML/redirect bodies, and retried on a short
 *   bounded ladder while the cache is still empty.
 * Issue #5022: pushes that need the list read share a read, and neither they nor
 *   the poll start one beside a read that is under way. Only the reply to the
 *   latest read is adopted, so reads that kept overtaking each other left the
 *   list standing still.
 */

'use client';

import { useState, useEffect, useCallback, useRef, startTransition } from 'react';
import type { Worktree } from '@/types/models';
import {
  detectAuthRedirect,
  detectNonJsonBody,
  type RepositorySummary,
} from '@/lib/api-client';
import { useRealtime } from '@/hooks/useRealtimeConnection';
import type { RealtimeEvent } from '@/lib/realtime/types';
import {
  applySavedWorktreeStatuses,
  currentWorktreeStatusGeneration,
  markWorktreeListFetched,
} from '@/lib/worktree-status';

/** Polling interval when at least one session is running (5s) */
export const POLLING_INTERVAL_ACTIVE = 5000;

/** Polling interval when no sessions are active (30s) */
export const POLLING_INTERVAL_IDLE = 30000;

/**
 * Issue #1120: while a live WebSocket push connection is established the poll is
 * only a fallback safety net, so it is throttled well below the polling-only
 * cadence. Session-status transitions and new messages arrive via push.
 */
export const POLLING_INTERVAL_ACTIVE_WS = 20000;
export const POLLING_INTERVAL_IDLE_WS = 60000;

/**
 * Issue #2059: short-retry ladder for a failed load while the cache is still
 * empty.
 *
 * Without it the only recovery from a failed first fetch is the ordinary poll,
 * which is 30s away (60s with a live push connection) — long enough that the
 * sidebar reads as "this user has no branches" rather than "the list has not
 * loaded". The ladder is bounded: three attempts, then the normal poll takes
 * over, so a server that is genuinely down is not hammered.
 *
 * Once a list has been rendered a failed poll is a stale list, not a blank
 * screen, and the next tick is soon enough. The exception is a push the list does
 * not show yet (Issue #5022): the next tick can be 60s away, so it retries too.
 */
export const INITIAL_LOAD_RETRY_DELAYS_MS = [2000, 5000, 10000] as const;

/**
 * Issue #5022: how long a push waits for others to share its read. Counted from
 * the first of them: a window each push extended would never end under a stream.
 */
const PUSH_WINDOW_MS = 500;

/**
 * Issue #5022: a read without an answer for this long is taken for lost, and no longer
 * holds up others. The time doubles whenever a read is replaced as lost, and an adopted
 * reply sets it back.
 */
const LOST_READ_MS = 30_000;

/**
 * Issue #5022: the longest that time gets. It doubles so that reads which always take
 * more than 30 seconds are waited for in the end; it is capped so that a server which
 * does not answer is still asked again.
 */
const LONGEST_LOST_READ_MS = 120_000;

/**
 * Apply a waiting edge (Issue #1788) to one cached worktree.
 *
 * Returns the same object when nothing changed, so the caller can keep the
 * previous array identity and skip the re-render.
 *
 * Two things are updated and one is deliberately not:
 *
 * - **`sessionStatusByInstance[instance]`** — only when the key already exists.
 *   Creating one would mean inventing `isRunning` / `isProcessing` for an
 *   instance this client has never seen, and those drive the sidebar dot.
 * - **`isWaitingForResponse`** — the worktree-level aggregate the badge counts
 *   and Review's `approval` filter matches on. Set directly on a `true` edge
 *   (an OR only ever widens); recomputed from the per-instance map on a `false`
 *   edge, so one instance finishing does not clear a worktree whose sibling
 *   instance is still waiting.
 * - **`sessionStatusByCli[cliTool]` is left alone.** That entry is the OR across
 *   every instance of a tool, and one instance's edge cannot decide it: an alias
 *   going quiet says nothing about the primary. It stays poll-driven (≤20s),
 *   which costs a stale dot rather than a wrong one.
 *
 * Exported for the Sessions tile's Auto-Yes tests (Issue #3863), which pin that
 * a copy made here carries the Auto-Yes maps over by reference.
 */
export function applyWaitingEdge(
  wt: Worktree,
  edge: { waiting: boolean; instance?: string | null; waitingKind?: string | null },
): Worktree {
  const instanceKey = edge.instance ?? null;
  const previousInstance = instanceKey ? wt.sessionStatusByInstance?.[instanceKey] : undefined;

  let sessionStatusByInstance = wt.sessionStatusByInstance;
  if (instanceKey && previousInstance && previousInstance.isWaitingForResponse !== edge.waiting) {
    sessionStatusByInstance = {
      ...wt.sessionStatusByInstance,
      [instanceKey]: {
        ...previousInstance,
        isWaitingForResponse: edge.waiting,
        waitingKind: (edge.waitingKind ?? null) as typeof previousInstance.waitingKind,
      },
    };
  }

  let isWaitingForResponse: boolean;
  if (edge.waiting) {
    isWaitingForResponse = true;
  } else {
    const entries = sessionStatusByInstance ? Object.values(sessionStatusByInstance) : [];
    isWaitingForResponse =
      entries.length > 0 ? entries.some((s) => s?.isWaitingForResponse === true) : false;
  }

  if (
    sessionStatusByInstance === wt.sessionStatusByInstance &&
    isWaitingForResponse === wt.isWaitingForResponse
  ) {
    return wt;
  }
  return { ...wt, sessionStatusByInstance, isWaitingForResponse };
}

/**
 * Issue #4606 r3 (P1-3, INV-P): which roster fetch each adopted worktree object came from. Every fetch
 * of `/api/worktrees` takes the next number when it starts; the objects it adopts (its reply, as
 * `setWorktrees` gets them) are stamped with it. A copy made later (a waiting edge, a running edge) is
 * another object and carries no stamp. Module-wide: the numbers of every cache on the page are one
 * order. Read only — nothing the hook returns, and no refresh, changes because of it.
 */
let worktreeFetchSeq = 0;
const worktreeFetchedBy = new WeakMap<Worktree, number>();

/** Issue #4606 r3: the number of the last roster fetch begun (a hold taken now waits for a later one). */
export function currentWorktreeFetchSeq(): number {
  return worktreeFetchSeq;
}

/**
 * Issue #4606 r3: whether `worktree` is an object a roster fetch begun after `seq` adopted (it succeeded:
 * a failed, refused or overtaken fetch adopts nothing).
 */
export function isWorktreeFetchedAfter(worktree: Worktree, seq: number): boolean {
  const fetched = worktreeFetchedBy.get(worktree);
  return fetched !== undefined && fetched > seq;
}

/**
 * Return value of useWorktreesCache hook.
 */
export interface UseWorktreesCacheReturn {
  /** List of worktrees */
  worktrees: Worktree[];
  /**
   * List of repositories returned by the same /api/worktrees response
   * (Issue #690). Used by the Sidebar to filter out hidden repositories.
   */
  repositories: RepositorySummary[];
  /** Whether the initial load is in progress */
  isLoading: boolean;
  /** Last error, if any */
  error: Error | null;
  /** Manually trigger a refresh */
  refresh: () => Promise<void>;
}

/**
 * Options of useWorktreesCache.
 */
export interface UseWorktreesCacheOptions {
  /**
   * Issue #3157: false skips the initial fetch and the polling loop, so the
   * unauthenticated `/login` screen sends no `/api/worktrees` request. Flipping
   * it back to true starts both as on a fresh mount. Defaults to true.
   */
  enabled?: boolean;
}

/**
 * Hook that provides cached access to the worktree list.
 *
 * Includes adaptive polling: 5s when any session is running, 30s when idle.
 * Pauses polling when the tab is hidden and resumes on visibility change.
 *
 * @returns Worktree list, loading state, error state, and refresh function
 */
export function useWorktreesCache(
  { enabled = true }: UseWorktreesCacheOptions = {},
): UseWorktreesCacheReturn {
  const [worktrees, setWorktrees] = useState<Worktree[]>([]);
  // Issue #690: Cache repositories alongside worktrees so the Sidebar
  // can filter out hidden repositories (visible=false) without an extra
  // round-trip.
  const [repositories, setRepositories] = useState<RepositorySummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const worktreesRef = useRef<Worktree[]>([]);
  /**
   * Issue #710: Tracks the currently-active polling interval (ms) so that
   * the worktrees-change effect can decide whether the existing setInterval
   * needs to be re-created. `null` means polling is currently stopped
   * (e.g. before initial start or while the tab is hidden).
   */
  const currentIntervalRef = useRef<number | null>(null);

  /**
   * Issue #2059: state for the empty-cache retry ladder. `retryAttemptRef` is
   * the index into INITIAL_LOAD_RETRY_DELAYS_MS for the *next* retry and resets
   * on every success; `retryTimerRef` holds the pending timer so unmount and a
   * subsequent success can both cancel it.
   */
  const retryAttemptRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Issue #2643: the last fetch failed. A re-fetch of an empty cache after a
  // failure goes back to "loading" so no commit reads as "loaded and empty".
  const lastFetchFailedRef = useRef(false);
  const refreshRef = useRef<() => Promise<void>>(async () => {});

  /**
   * Issue #5022: pushes are numbered. `shownPushSeqRef` is the last one the list
   * on screen includes, so it moves only when a reply is adopted.
   */
  const pushSeqRef = useRef(0);
  const shownPushSeqRef = useRef(0);
  const pushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * When the latest read began; null once it has ended. An overtaken read is not tracked.
   * By `performance.now()`: a wall clock set back would make the read hold up others longer.
   */
  const readStartedAtRef = useRef<number | null>(null);
  /** How long a read may go without an answer before it is taken for lost. */
  const lostReadMsRef = useRef(LOST_READ_MS);
  /** Mounted and enabled. While false, no read may leave a timer behind. */
  const activeRef = useRef(false);

  const cancelRetry = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const cancelPushRead = useCallback(() => {
    if (pushTimerRef.current !== null) {
      clearTimeout(pushTimerRef.current);
      pushTimerRef.current = null;
    }
  }, []);

  /**
   * Read, for a caller that has given the latest read its time. If that one still has not
   * ended it is lost, and the next gets twice as long. Whether it has ended is what is
   * asked, not how much time is left: a timer can fire just short of its delay.
   */
  const readOverLost = useCallback(() => {
    if (readStartedAtRef.current !== null) {
      lostReadMsRef.current = Math.min(lostReadMsRef.current * 2, LONGEST_LOST_READ_MS);
    }
    void refreshRef.current();
  }, []);

  /** Read in `delayMs` if some push is not on screen yet; replaces an earlier plan. */
  const planPushRead = useCallback(
    (delayMs: number) => {
      cancelPushRead();
      if (!activeRef.current || pushSeqRef.current === shownPushSeqRef.current) return;
      pushTimerRef.current = setTimeout(() => {
        pushTimerRef.current = null;
        readOverLost();
      }, delayMs);
    },
    [cancelPushRead, readOverLost],
  );

  /** How much longer the latest read may hold up others: 0 when it has ended or is lost. */
  const readHoldMs = useCallback(
    () =>
      readStartedAtRef.current === null
        ? 0
        : Math.max(0, readStartedAtRef.current + lostReadMsRef.current - performance.now()),
    [],
  );

  /** A push says the list has changed: read it, together with the pushes that follow. */
  const notePush = useCallback(() => {
    pushSeqRef.current += 1;
    // A planned read, or the end of the one under way, takes this push along.
    if (pushTimerRef.current === null) planPushRead(Math.max(PUSH_WINDOW_MS, readHoldMs()));
  }, [planPushRead, readHoldMs]);

  // Issue #1120: realtime push integration. When connected, session-status and
  // new-message events arrive via WebSocket and the poll is throttled to a
  // fallback cadence. On disconnect the normal cadence is restored automatically.
  const { connected, subscribe, unsubscribe, addListener } = useRealtime();
  const connectedRef = useRef(connected);
  connectedRef.current = connected;

  const refresh = useCallback(async () => {
    // Issue #4190: only the latest request is adopted, so a reply held up
    // before hidden cannot overwrite what the read on coming back returned.
    const requestSeq = ++refreshSeqRef.current;
    // Issue #4606 r3: this fetch's place in the page's order of roster fetches.
    const fetchSeq = ++worktreeFetchSeq;
    // Issue #5022: this read includes every push so far. It replaces their planned
    // read, and is itself replaced if it gets lost.
    const includedPushSeq = pushSeqRef.current;
    readStartedAtRef.current = performance.now();
    planPushRead(lostReadMsRef.current);
    try {
      setError(null);
      // Issue #2643: retrying an empty cache after a failure is a load, not a
      // settled empty list. A successful-but-empty cache is left alone so its
      // polls do not flip the spinner on and off.
      if (lastFetchFailedRef.current && worktreesRef.current.length === 0) {
        setIsLoading(true);
      }
      // Issue #3594: a status saved while this request is out must not be
      // undone by its (older) reply — see applySavedWorktreeStatuses.
      const statusGeneration = currentWorktreeStatusGeneration();
      const response = await fetch('/api/worktrees');
      // Issue #2059: an unauthenticated request resolves as the /login HTML
      // page with status 200, and a proxy interstitial resolves as HTML too.
      // `response.json()` on either one throws a SyntaxError that reads as a
      // parse bug; both guards come from api-client so this call site and
      // `fetchApi` reject exactly the same responses.
      const redirectError = detectAuthRedirect(response);
      if (redirectError) {
        throw redirectError;
      }
      if (!response.ok) {
        throw new Error(`Failed to fetch worktrees: ${response.status}`);
      }
      const formatError = detectNonJsonBody(response);
      if (formatError) {
        throw formatError;
      }
      const data = await response.json();
      if (requestSeq !== refreshSeqRef.current) return;
      const wts = applySavedWorktreeStatuses<Worktree>(data.worktrees ?? [], statusGeneration);
      const repos = data.repositories ?? [];
      // Issue #4606 r3: the objects this fetch adopts are its (read by `isWorktreeFetchedAfter`).
      for (const wt of wts) {
        if (wt !== null && typeof wt === 'object') worktreeFetchedBy.set(wt, fetchSeq);
      }
      // Mark polling state updates as low-priority transitions so urgent
      // user interactions (clicks, keypresses) are never blocked by a
      // poll-induced list reorder landing mid-click.
      startTransition(() => {
        setWorktrees(wts);
        setRepositories(repos);
        // Issue #2643: 読込完了は一覧と同じ transition で確定させる。transition の外で
        // false にすると「isLoading=false かつ一覧が空」のコミットが一度挟まり、
        // `/` がリポジトリ 0 件の画面を一瞬出す。
        setIsLoading(false);
      });
      worktreesRef.current = wts;
      // Issue #3594: a row holding its pick waits for a list fetch like this.
      markWorktreeListFetched(statusGeneration);
      lastFetchFailedRef.current = false;
      // A success ends the ladder: cancel a scheduled retry and rearm the
      // sequence for a future empty-cache failure.
      retryAttemptRef.current = 0;
      cancelRetry();
      // Issue #5022: pushes that came during this read get one of their own.
      readStartedAtRef.current = null;
      lostReadMsRef.current = LOST_READ_MS;
      shownPushSeqRef.current = includedPushSeq;
      planPushRead(PUSH_WINDOW_MS);
    } catch (err) {
      if (requestSeq !== refreshSeqRef.current) return;
      readStartedAtRef.current = null;
      cancelPushRead();
      const fetchError = err instanceof Error ? err : new Error(String(err));
      // Issue #2059: the only place a failed worktree load became visible was
      // WorktreeSelectionContext's polling effect, which never runs in the app
      // (WorktreesCacheProvider always supplies externalWorktrees, so that
      // effect early-returns). This is the reachable call site.
      console.error('[useWorktreesCache] Failed to fetch worktrees:', fetchError);
      lastFetchFailedRef.current = true;
      setError(fetchError);
      setIsLoading(false);

      // Retry only while the cache is still empty or behind a push — see the
      // constant's doc.
      const attempt = retryAttemptRef.current;
      const worthRetrying =
        worktreesRef.current.length === 0 || pushSeqRef.current !== shownPushSeqRef.current;
      if (activeRef.current && worthRetrying && attempt < INITIAL_LOAD_RETRY_DELAYS_MS.length) {
        retryAttemptRef.current = attempt + 1;
        cancelRetry();
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          if (readHoldMs() > 0) {
            // Issue #5022: a retry for a push leaves it to the read under way; one for
            // an empty list does not wait.
            if (worktreesRef.current.length === 0) void refreshRef.current();
            return;
          }
          readOverLost();
        }, INITIAL_LOAD_RETRY_DELAYS_MS[attempt]);
      }
    }
  }, [cancelPushRead, cancelRetry, planPushRead, readHoldMs, readOverLost]);

  // The retry timer calls through a ref so the scheduled callback always runs
  // the current `refresh` without making `refresh` depend on itself.
  refreshRef.current = refresh;

  // Initial fetch
  useEffect(() => {
    if (!enabled) return;
    activeRef.current = true;
    refresh();
    // Issue #2059: never leave a retry armed after unmount. Issue #5022: nor a
    // read for a push, and neither of them once disabled.
    return () => {
      activeRef.current = false;
      cancelPushRead();
      cancelRetry();
    };
  }, [enabled, refresh, cancelPushRead, cancelRetry]);

  // Issue #4190: a reply landing after unmount is not adopted.
  useEffect(() => () => { refreshSeqRef.current += 1; }, []);

  /**
   * Returns true if any cached worktree is currently running a session.
   * Reads from `worktreesRef` so it always sees the latest list regardless
   * of closure capture.
   */
  const hasActiveSession = useCallback(
    () => worktreesRef.current.some((wt) => wt.isSessionRunning === true),
    [],
  );

  /**
   * Desired poll interval given the current active/idle state and whether a live
   * push connection is up. Issue #1120: connected → throttled fallback cadence.
   */
  const getDesiredInterval = useCallback(() => {
    const active = hasActiveSession();
    if (connectedRef.current) {
      return active ? POLLING_INTERVAL_ACTIVE_WS : POLLING_INTERVAL_IDLE_WS;
    }
    return active ? POLLING_INTERVAL_ACTIVE : POLLING_INTERVAL_IDLE;
  }, [hasActiveSession]);

  /**
   * Stops the currently-active polling interval (if any) and clears the
   * `currentIntervalRef` so future starts can re-evaluate the desired
   * interval.
   */
  const stopPolling = useCallback(() => {
    if (intervalRef.current !== null) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    currentIntervalRef.current = null;
  }, []);

  /**
   * (Re)starts polling. Computes the desired interval based on the latest
   * `hasActiveSession()` reading, stores it in `currentIntervalRef`, and
   * schedules a new setInterval. Any previously-active interval is
   * cleared first via `stopPolling()`.
   */
  const startPolling = useCallback(() => {
    stopPolling();
    const interval = getDesiredInterval();
    currentIntervalRef.current = interval;
    intervalRef.current = setInterval(() => {
      // Issue #5022: reads slower than the interval would overtake each other forever.
      if (readHoldMs() > 0) return;
      readOverLost();
    }, interval);
  }, [getDesiredInterval, readHoldMs, readOverLost, stopPolling]);

  // Adaptive polling: initial start + visibility change handling
  useEffect(() => {
    if (!enabled) return;
    const handleVisibilityChange = () => {
      if (document.hidden) {
        stopPolling();
      } else {
        refresh();
        startPolling();
      }
    };

    // Start polling after initial load settles (next tick). Issue #4190:
    // enabled while hidden → no timer; `visible` refreshes once and starts it.
    const timeoutId = setTimeout(() => {
      if (!document.hidden) startPolling();
    }, 0);

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearTimeout(timeoutId);
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [enabled, refresh, startPolling, stopPolling]);

  // Sync worktreesRef and re-evaluate the polling interval when worktrees
  // change. Issue #710: if the active/idle state changed, restart polling
  // with the new desired interval; otherwise this is a no-op.
  useEffect(() => {
    worktreesRef.current = worktrees;

    // Skip while the tab is hidden (visibilitychange handles re-start).
    if (typeof document !== 'undefined' && document.hidden) {
      return;
    }
    // Skip when polling is not yet running. The adaptive-polling useEffect
    // owns the initial start (and visibilitychange handles restoration).
    if (currentIntervalRef.current === null) {
      return;
    }
    // Issue #1120: `connected` is included in the deps so a WS connect/disconnect
    // transition also re-evaluates and restarts polling at the new cadence.
    const desired = getDesiredInterval();
    if (currentIntervalRef.current !== desired) {
      startPolling();
    }
  }, [worktrees, connected, getDesiredInterval, startPolling]);

  // Issue #1120: subscribe to every cached worktree room so session-status and
  // new-message pushes arrive for any branch shown in the sidebar. Worktree ids
  // are space-free slugs, so a sorted, space-joined key is a stable set key.
  const worktreeIdsKey = worktrees.map((wt) => wt.id).sort().join(' ');
  useEffect(() => {
    const ids = worktreeIdsKey.length > 0 ? worktreeIdsKey.split(' ') : [];
    ids.forEach((id) => subscribe(id));
    return () => {
      ids.forEach((id) => unsubscribe(id));
    };
  }, [worktreeIdsKey, subscribe, unsubscribe]);

  // Issue #1120: apply push events to the cached list immediately. Those that do not
  // carry what changed ask for a read instead (Issue #5022).
  useEffect(() => {
    return addListener((event: RealtimeEvent) => {
      if (event.type === 'session_status_changed' && typeof event.worktreeId === 'string') {
        const targetId = event.worktreeId;

        // Issue #1788: the waiting edge rides the same event type. Handled
        // before the running/stopped branch and returning on its own, because a
        // waiting frame carries no `isRunning` at all (it cannot know — see
        // SessionStatusEvent) and the old `typeof isRunning !== 'boolean'`
        // guard below would drop it on the floor.
        const waiting = (event as { isWaitingForResponse?: boolean }).isWaitingForResponse;
        if (typeof waiting === 'boolean') {
          const instance = (event as { instance?: string | null }).instance ?? null;
          const waitingKind = (event as { waitingKind?: string | null }).waitingKind ?? null;
          startTransition(() => {
            setWorktrees((prev) => {
              let changed = false;
              const next = prev.map((wt) => {
                if (wt.id !== targetId) return wt;
                const updated = applyWaitingEdge(wt, { waiting, instance, waitingKind });
                if (updated !== wt) changed = true;
                return updated;
              });
              return changed ? next : prev;
            });
          });
          return;
        }

        const isRunning = (event as { isRunning?: boolean }).isRunning;
        if (typeof isRunning !== 'boolean') return;
        // Issue #1171: a SCOPED stop (a single agent instance / CLI ended, so the
        // event carries a `cliTool` or `instance`) does NOT imply the whole
        // worktree stopped — another instance may still be running. Forcing the
        // aggregate `isSessionRunning` to false here would flip the sidebar/header
        // to idle while a sibling session runs. Re-fetch the server-computed
        // aggregate instead. Unscoped stops (kill-all) and any running transition
        // keep the direct set below (unchanged behavior).
        const scoped =
          (event as { cliTool?: string | null }).cliTool != null ||
          (event as { instance?: string | null }).instance != null;
        if (scoped && isRunning === false) {
          notePush();
          return;
        }
        startTransition(() => {
          setWorktrees((prev) => {
            let changed = false;
            const next = prev.map((wt) => {
              if (wt.id === targetId && wt.isSessionRunning !== isRunning) {
                changed = true;
                return { ...wt, isSessionRunning: isRunning };
              }
              return wt;
            });
            return changed ? next : prev;
          });
        });
      } else if (event.type === 'message' || event.type === 'message_updated') {
        // New / updated message → pull fresh sidebar metadata (unread, last message).
        notePush();
      }
    });
  }, [addListener, notePush]);

  return { worktrees, repositories, isLoading, error, refresh };
}
