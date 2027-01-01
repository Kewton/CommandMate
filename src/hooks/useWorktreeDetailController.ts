'use client';

/**
 * useWorktreeDetailController (Issue #755)
 *
 * State-management controller hook extracted from WorktreeDetailRefactored.tsx
 * as a pure structural refactor (no behavior change). Owns all the worktree
 * detail screen's shared state, effects, and handlers that are consumed by both
 * the PC (WorktreeDetailDesktop) and Mobile render branches:
 * - Real-time terminal output polling / prompt detection / Auto-Yes
 * - useReducer-based UI state, file tabs, file operations, search
 * - Worktree data fetching, recovery, and session lifecycle handlers
 *
 * The parent WorktreeDetailRefactored.tsx is now a thin orchestrator that calls
 * this hook, destructures the returned values, and branches to the Desktop /
 * Mobile presentation. pendingInsertText state lives in usePendingInsertText.
 *
 * Based on Issue #13 UX Improvement design specification.
 */

import React, { useEffect, useLayoutEffect, useCallback, useMemo, useState, useRef, useSyncExternalStore } from 'react';
import { useRouter, usePathname, useSearchParams } from 'next/navigation';
import { AGENT_MODE_UNKNOWN } from '@/types/cli-tool-contracts';
import { useWorktreeUIState } from '@/hooks/useWorktreeUIState';
import { useIsMobile } from '@/hooks/useIsMobile';
import { isForeignSessionResponse } from '@/hooks/useTerminalPanePolling';
import { isUnreadableResponse, useScreenUnreadable } from '@/hooks/useScreenUnreadable';
import { useSidebarContext } from '@/contexts/SidebarContext';
import { useOptionalWorktreesCacheContext } from '@/components/providers/WorktreesCacheProvider';
import {
  currentWorktreeStatusGeneration,
  noteWorktreeStatusSync,
  resolveWorktreeStatusEvents,
} from '@/lib/worktree-status';
import { type WorktreeStatus } from '@/components/mobile/MobileHeader';
import { type MobileTab } from '@/components/mobile/MobileTabBar';
import { useFileSearch } from '@/hooks/useFileSearch';
import { useActivityBarState } from '@/hooks/useActivityBarState';
import { useWorktreeVerification } from '@/hooks/useWorktreeVerification';
import type { ActivityId } from '@/config/activity-bar-config';
import { useFileTabs, MAX_FILE_TABS } from '@/hooks/useFileTabs';
import { usePendingInsertText } from '@/hooks/usePendingInsertText';
import {
  deriveWorktreeStatus,
  parseMessageTimestamps,
} from '@/components/worktree/WorktreeDetailSubComponents';
import { UPLOADABLE_EXTENSIONS, getMaxFileSize, isUploadableExtension } from '@/config/uploadable-extensions';
import { useToast } from '@/components/common/Toast';
import { useConfirm } from '@/components/ui/ConfirmDialog';
import { useAutoYes } from '@/hooks/useAutoYes';
import type { AutoYesDecisionPublished } from '@/types/auto-yes-decision';
import { buildPromptResponseBody } from '@/lib/prompt-response-body-builder';
import { newSendOperationKey } from '@/types/send-operation-key';
import {
  promptResponseNotice,
  noReplyPromptResponse,
  readPromptResponseReply,
  type PromptResponseOutcome,
} from '@/lib/prompt-response-outcome';
import { isTrustConfirmationFrame, readSelectionListShape } from '@/lib/detection/selection-shape';
import {
  NO_SELECTION_LIST_READING,
  isSameSelectionListReading,
  readSelectionListFrame,
  type SelectionListReading,
} from '@/lib/session/selection-list-ops';
import { useAppUpdate } from '@/contexts/AppUpdateContext';
import { type AutoYesToggleParams } from '@/components/worktree/AutoYesToggle';
import { isReleasedByRestart, type AutoYesStopReason } from '@/config/auto-yes-config';
import { shouldDisableAutoFollow } from '@/config/terminal-surface-spec';
import { isAutoYesNotAnsweringReason, type AutoYesInstanceSummary } from '@/types/auto-yes';
import { parseToolPolicyRefusal, ToolPolicyRefusalError } from '@/lib/tool-policy/refusal-view';
import { DEFAULT_AUTO_YES_ANSWER_MODE, isAutoYesAnswerMode } from '@/types/auto-yes-answer-mode';
import type { CurrentOutputResponseBody } from '@/lib/session/current-output-types';
import {
  PANE_GATE_NOTHING_ARRIVED,
  isSamePaneGateState,
  type PaneGateState,
} from '@/lib/session/pane-gate-state';
import type { Worktree, ChatMessage, LivePromptData, FileContent } from '@/types/models';
import { isAnswerablePromptData } from '@/types/models';
import {
  isCliToolType,
  isValidInstanceId,
  agentInstancesFromSelectedAgents,
  getActiveInstanceLabel,
  getInstanceLabel,
  type CLIToolType,
  type AgentInstance,
} from '@/lib/cli-tools/types';
import { ApiError, detectAuthRedirect, detectNonJsonBody, fetchApiResponse } from '@/lib/api-client';
import {
  beginHandoffPageOperation,
  beginHandoffPageResponseReport,
  fetchForHandoffPage,
  handoffPageOperationOptions,
} from '@/lib/handoff/page-owner';
import { readRunningInstancesForPage } from '@/hooks/page-owned-reads';
import { API_POLL_TIMEOUT_MS } from '@/config/api-timeout-config';
import type { SessionKillTarget } from '@/types/terminal-split-pane';
import {
  ensureClientDefaultSelectedAgents,
  getClientDefaultSelectedAgents,
} from '@/config/default-agents';
import { useMobileSelectedInstances } from '@/hooks/useMobileSelectedInstances';
import { useTranslations } from 'next-intl';
import { useFileOperations } from '@/hooks/useFileOperations';
import { encodePathForUrl } from '@/lib/url-path-encoder';
import { useHistoryFilters } from '@/hooks/useHistoryFilters';
import { useDiffViewerState } from '@/hooks/useDiffViewerState';
import { useVisibilityRecovery } from '@/hooks/useVisibilityRecovery';
import { SESSION_INSTANCE_QUERY_PARAM } from '@/lib/sidebar-utils';
import {
  askHandoffClose,
  beginHandoffOpening,
  closeHandoffOpening,
  handoffStoreSnapshot,
  type HandoffClosePath,
  type HandoffOpeningToken,
  type SessionStopResult,
} from '@/lib/handoff/close-rule';
import {
  handoffRegistrySnapshot,
  handoffPageMayStart,
  assertHandoffPageRequestMayLeave,
  beginHandoffPageRequest,
  isHandoffPageOperationRefused,
  publishHandoffPageView,
  registerHandoffPage,
  reportHandoffPageAuthenticated,
  reportHandoffPageResponse,
  subscribeHandoffRegistry,
  unregisterHandoffPage,
  type HandoffPageOperation,
  type HandoffPageRegistration,
  type HandoffPageRequest,
} from '@/lib/handoff/page-registration';
import { handoffTakeBackOf } from '@/lib/handoff/take-back';
import {
  isAutoYesEnterSentToCurrentPrompt,
  type AutoYesEnterFallbackReading,
} from '@/lib/polling/auto-yes-enter-sent';

// ============================================================================
// Constants
// ============================================================================

/** localStorage key prefix for persisting the active CLI tool tab per worktree */
const ACTIVE_CLI_TAB_STORAGE_KEY_PREFIX = 'activeCliTab-';

/**
 * Issue #869: localStorage key prefix for the active agent *instance* per
 * worktree. Supersedes `activeCliTab-<wt>` (which stored a bare CLI tool id).
 * Migration: when the new key is absent we fall back to the legacy key, whose
 * value is a primary instance id (primary instance id === its CLI tool id).
 */
const ACTIVE_INSTANCE_STORAGE_KEY_PREFIX = 'activeInstanceId-';

// ============================================================================
// Types
// ============================================================================

/** Props for WorktreeDetailRefactored component */

/**
 * API response shape for current output endpoint.
 *
 * Fields whose name and type match `CurrentOutputResponseBody` (Issue #3229)
 * come from it: `isRunning` stays required, the rest stay optional. Hand-written
 * below: `promptData` (read through `LivePromptData`), `agentMode` (read as a
 * plain string) and `autoYes` (this controller reads a looser shape).
 */
type CurrentOutputResponse = Pick<CurrentOutputResponseBody, 'isRunning'> &
  Partial<
    Pick<
      CurrentOutputResponseBody,
      | 'cliToolId'
      | 'isPromptWaiting'
      /** Issue #2870: whether `/prompt-response` would answer `promptData`; absent when not judged. */
      | 'promptAnswerable'
      | 'fullOutput'
      | 'realtimeSnippet'
      | 'thinking'
      /** Issue #473: OpenCode TUI selection list active flag */
      | 'isSelectionListActive'
      /** Issue #1017: Codex pager/edit-previous mode (subset of isSelectionListActive) */
      | 'isPagerActive'
      /** Issue #2369: a dismiss-only overlay is on the pane (`Esc to close`). */
      | 'isDismissablePanelActive'
      /** Issue #1017: the frame is on screen and nobody could classify it. */
      | 'isUnclassifiedActive'
      /** Issue #2238: the merged status verdict (`idle`/`ready`/`running`/`waiting`). */
      | 'sessionStatus'
      /** Issue #3179: epoch ms the agent began launching, while it is still starting. */
      | 'startingSince'
      /** Issue #3821: Auto-Yes's decision about `promptData`; absent from an older server. */
      | 'autoYesDecision'
      /** Issue #3863: the enabled grant's answer mode; absent while off and from an older server. */
      | 'autoYesAnswerMode'
    >
  > & {
  /** Issue #1738: may be the degraded structured form published since #1725. */
  promptData?: LivePromptData;
  /**
   * Issue #2592: which permission mode the agent is in, or `'unknown'`.
   *
   * Read from the payload rather than derived from `fullOutput` here, unlike
   * `useTerminalPanePolling` — this controller has ONE delivery path (its own
   * HTTP poll) and consumes no `terminal_snapshot`, so there is no second path
   * for a payload field to fall out of step with. `?? AGENT_MODE_UNKNOWN` covers
   * a server that predates the field.
   */
  agentMode?: string;
  autoYes?: {
    enabled: boolean;
    expiresAt: number | null;
    stopReason?: AutoYesStopReason;
    /** Issue #3397: the last Enter Auto-Yes sent to an unreadable choice screen. */
    lastEnterFallback?: AutoYesEnterFallbackReading | null;
  };
  /** Issue #501: Server-side auto-yes response timestamp for client duplicate prevention */
  lastServerResponseTimestamp?: number | null;
  /** Issue #501: Whether server-side auto-yes poller is active */
  serverPollerActive?: boolean;
};

/**
 * What this controller's poll last said about the frame of the agent it polls.
 *
 * The shared {@link PaneGateState} — the SAME frame facts the PC split reads off
 * its own pane hook. The phone's composer and pads are docked outside
 * `MobileTerminalTab`, which owns that hook, so the facts have to reach them
 * through this controller's own poll (Issue #2592, #3179).
 *
 * Plus `offersPlanApprove` (Issue #2809): the frame is Command Code's plan
 * review, where `Enter` runs the focused action, so the phone's docked pad drops
 * it as ChatSurface's does (#2793). PC reads that off `terminal.output`; this
 * controller keeps no frame (#736), only the boolean.
 */
interface ControllerPaneGateState extends PaneGateState {
  offersPlanApprove: boolean;
  /**
   * Issue #3758: the selection list is a folder-trust confirmation. Read off
   * the same response's frame, for the same reason `offersPlanApprove` is: the
   * docked pad holds no frame.
   */
  isTrustConfirmationActive: boolean;
}

/** {@link ControllerPaneGateState} before anything has arrived for the polled agent. */
const CONTROLLER_PANE_GATE_NOTHING_ARRIVED: ControllerPaneGateState = Object.freeze({
  ...PANE_GATE_NOTHING_ARRIVED,
  offersPlanApprove: false,
  isTrustConfirmationActive: false,
});

// ============================================================================
// Constants
// ============================================================================

/** Polling interval when terminal is active (ms) */
const ACTIVE_POLLING_INTERVAL_MS = 2000;

/** Polling interval when terminal is idle (ms) */
const IDLE_POLLING_INTERVAL_MS = 5000;

/**
 * Issue #4484: how long a `?instance=` request may stay unapplied before the
 * screen gives up and says so — two idle polls, so a roster that was briefly
 * different (a stand-in roster, a save not seen yet) gets one more look.
 */
export const INSTANCE_QUERY_GRACE_MS = 2 * IDLE_POLLING_INTERVAL_MS;

/** Issue #4484: a `?instance=` request not yet applied or ended. */
interface PendingInstanceQuery {
  /** The worktree whose URL asked; leaving it ends the request. */
  worktreeId: string;
  instanceId: string;
  token: number;
  /** `Date.now()` when the URL was taken; the grace runs from here. */
  startedAt: number;
  /** PC: the active instance was set to X (the layout is applying it). */
  activated: boolean;
  /** PC: the active instance before that, restored if it is never applied. */
  previousActiveId: string | null;
}

/**
 * Issue #2498: backoff ladder for a failed detail load, ported from
 * `INITIAL_LOAD_RETRY_DELAYS_MS` in useWorktreesCache (`:53`).
 *
 * It only arms while the screen has *nothing* to show — i.e. the first load
 * failed and `worktree` is still null. In that state the only other recovery
 * path is the ordinary poll one IDLE_POLLING_INTERVAL_MS away, so the ladder
 * front-loads a 2s attempt before falling back to it. Bounded to three
 * attempts, so a server that is genuinely down is not hammered.
 *
 * Once a worktree HAS been rendered the ladder stays out of the way: a failed
 * poll is a stale screen, not a blank one, and the poll itself is the retry.
 */
/**
 * Issue #3723: how often the whole-worktree Auto-Yes map is re-read while any
 * instance is armed, so a contract that starts (or ends) on an instance with the
 * page open adds (or drops) the toggle's "blocked by contract" note without a
 * reload. Separate from the 2 s / 5 s detail poll, and much slower: the
 * current-output poll does not carry the contract verdict (its route is out of
 * this change), the server re-reads the policy at most every 5 s
 * (AUTO_YES_POLICY_CACHE_TTL_MS), and a task changes state on the scale of
 * minutes — a note up to ~12 s late costs nothing, one request per poll would.
 * Nothing is re-read while every instance is disarmed: the note is shown only
 * on an armed toggle.
 */
export const AUTO_YES_CONTRACT_REFRESH_MS = 12_000;

export const DETAIL_LOAD_RETRY_DELAYS_MS = [2000, 5000, 10000] as const;

/**
 * Issue #2498: consecutive `fetchWorktree()` failures tolerated before the
 * screen admits to being stale.
 *
 * A phone that loses signal for a moment fails one poll and recovers on the
 * next; announcing that would be noise. Three consecutive failures (6-15s,
 * depending on the active/idle cadence) is long enough to mean something.
 */
export const STALE_BANNER_FAILURE_THRESHOLD = 3;

/**
 * Issue #4227 (G-4): how long "end" waits for the mem mode before it opens the plain
 * confirmation instead. The read only chooses the dialog; it must not make "end" hang.
 */
export const END_MODE_READ_TIMEOUT_MS = 5000;

/**
 * Issue #2499: transport options every poll on this screen uses.
 *
 * **Who owns the retry.** #2498 put the retry ladder above and the consecutive-
 * failure counter behind {@link STALE_BANNER_FAILURE_THRESHOLD} in this hook,
 * and #2499 gave the shared client a retry ladder of its own. Stacking them
 * would be wrong in both directions: three transport-level attempts would turn
 * one *screen-level* failure into three requests AND delay the counter's
 * increment by up to 20s, so the stale banner — which is specified as "three
 * consecutive failed polls" — would need nine failed requests and the better
 * part of a minute to appear.
 *
 * So the split is: **this hook owns retry, the transport owns the deadline.**
 * `retries: 0` keeps one poll equal to one request, which is what makes the
 * counter mean what its name says; {@link API_POLL_TIMEOUT_MS} supplies the
 * thing the hook could never do for itself, which is make a hung request fail
 * at all. Before this, a poll that never settled never incremented the counter
 * and never fired the banner either — the screen just stayed silently stale.
 */
const POLL_REQUEST_OPTIONS = { timeoutMs: API_POLL_TIMEOUT_MS, retries: 0 } as const;

/** Default worktree name when not loaded */
const DEFAULT_WORKTREE_NAME = 'Unknown';

// ============================================================================
// Main Component
// ============================================================================

/**
 * WorktreeDetailRefactored - Integrated worktree detail component
 *
 * @example
 * ```tsx
 * <WorktreeDetailRefactored worktreeId="feature-123" />
 * ```
 */

/**
 * What a kill-session that threw says about the session (Issue #4160).
 *
 * - `ended`: a 404, the session is already gone.
 * - `refused`: a 4xx, or never sent because the device is offline. It did not happen.
 * - `errored`: a 5xx. The server has finished and something went wrong, maybe after the
 *   session ended.
 * - `silent`: the deadline or no answer. The server may still be working on it.
 */
function classifyKillFailure(err: unknown): 'ended' | 'refused' | 'errored' | 'silent' {
  if (!(err instanceof ApiError)) return 'silent';
  if (err.kind === 'offline') return 'refused';
  if (err.kind !== 'http') return 'silent';
  if (err.status === 404) return 'ended';
  if (err.status >= 500) return 'errored';
  return err.status >= 400 ? 'refused' : 'silent';
}

/**
 * Issue #4345 1b: the kill-session POST, as `worktreeApi.killSession` sends it (the same request
 * through `fetchApiResponse`, the same `ApiError`s: the redirect to /login, a non-2xx with the
 * error body's message, a non-JSON body, a body that does not parse), with its answer reported
 * through the hand-off gateway (`reportHandoffPageResponse`) for `authRequest` — the registration
 * the kill left under — as soon as the response is in hand, before its body is read and before
 * its status is folded into an `ApiError`. The kill's classification ({@link classifyKillFailure})
 * and what it records are unchanged.
 */
async function killSessionThroughGateway(
  worktreeId: string,
  target: SessionKillTarget,
  authRequest: HandoffPageRequest
): Promise<void> {
  const query = new URLSearchParams();
  if (target.cliToolId) query.set('cliTool', target.cliToolId);
  if (target.instanceId) query.set('instance', target.instanceId);
  const queryString = query.toString();
  try {
    const response = await fetchApiResponse(`/api/worktrees/${worktreeId}/kill-session${queryString ? `?${queryString}` : ''}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Issue #4345 1c 再指示 2 (K1): the gate, right before the fetch — a kill the page may not start
      // is not sent (`HandoffPageOperationRefusedError`, passed through below untouched).
      beforeFetch: () => assertHandoffPageRequestMayLeave(authRequest),
    });
    reportHandoffPageResponse(authRequest, response);
    const redirectError = detectAuthRedirect(response);
    if (redirectError) throw redirectError;
    if (!response.ok) {
      let errorBody: { error?: string } = {};
      if ((response.headers?.get('content-type') ?? '').includes('application/json')) {
        try {
          errorBody = (await response.json()) as { error?: string };
        } catch {
          errorBody = {};
        }
      }
      throw new ApiError(errorBody.error || `HTTP error ${response.status}`, response.status, errorBody);
    }
    const formatError = detectNonJsonBody(response);
    if (formatError) throw formatError;
    await response.json();
  } catch (error) {
    if (error instanceof ApiError || isHandoffPageOperationRefused(error)) throw error;
    throw new ApiError(error instanceof Error ? error.message : 'Unknown error', 0, error);
  }
}

/** Issue #4345 1c 再指示 1: the layout phase in the browser; `useEffect` where there is no DOM (SSR). */
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function useWorktreeDetailController({ worktreeId }: { worktreeId: string }) {
  const isMobile = useIsMobile();
  // Issue #874: ref mirror so the message/output fetchers (which read state via
  // refs to keep a stable identity) can mobile-gate the `instance` query param
  // without being recreated on every isMobile change.
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  // Issue #747: the sidebar toggle left DesktopHeader (it is the sidebar's own
  // button since #3512, which reads SidebarContext directly), so DesktopHeader
  // no longer needs `toggle` here.
  const { openMobileDrawer } = useSidebarContext();
  const router = useRouter();
  const pathname = usePathname();
  // Issue #2656: the sidebar's sessions view opens `/worktrees/<id>?instance=<instanceId>`.
  const searchParams = useSearchParams();
  const requestedInstanceId = searchParams?.get(SESSION_INSTANCE_QUERY_PARAM) ?? null;
  const { state, actions } = useWorktreeUIState();
  const tWorktree = useTranslations('worktree');
  const tError = useTranslations('error');
  const tCommon = useTranslations('common');
  const tAutoYes = useTranslations('autoYes');
  const confirm = useConfirm();

  // Issue #839: Stale-while-revalidate priming. The worktree *list* is already
  // cached by useWorktreesCache (exposed via WorktreesCacheProvider). When the
  // user opens a detail screen for a worktree that is already in that cache, we
  // seed the local `worktree` state from the cached list item so the screen
  // renders immediately with real data instead of flashing "Loading worktree
  // info...". The background fetchWorktree() below still runs and overwrites the
  // seeded value with the authoritative (full) detail payload (fresh > cached).
  //
  // Read through the *context* (non-throwing variant) rather than calling
  // useWorktreesCache() directly: a second direct call would spawn an extra
  // /api/worktrees poller, the regression Issue #709 fixed. When the provider is
  // absent (isolated unit tests) this degrades to the cache-miss path.
  const cache = useOptionalWorktreesCacheContext();
  const initialFromCache = cache?.worktrees.find((w) => w.id === worktreeId) ?? null;

  // Local state for worktree data and loading status
  const [worktree, setWorktree] = useState<Worktree | null>(initialFromCache);
  // On a cache hit we already have data to show, so skip the full-screen loading
  // gate; on a cache miss fall back to the previous loading-first behavior.
  const [loading, setLoading] = useState(initialFromCache === null);

  // Issue #3594: the lifecycle status can now be changed from any branch row's
  // "…", which re-fetches the list. Carry a change of the cached value for this
  // worktree into the screen's copy at once (the Info field reads it), instead
  // of waiting for the next detail poll. Only a CHANGE of the cached value is
  // applied, so a value just saved here is not undone by an older list.
  const cachedLifecycleStatus = cache?.worktrees.find((w) => w.id === worktreeId)?.status;
  const lastCachedLifecycleStatusRef = useRef(cachedLifecycleStatus);
  // The last sync taken from the list, placed on the same clock as saves
  // (Info's own included), so a detail fetch that started before it cannot
  // overwrite it with the older value it read, and a save made after it wins
  // over it (see fetchWorktree).
  const statusSyncRef = useRef<{ at: number; status: Worktree['status'] | undefined }>({
    at: 0,
    status: undefined,
  });
  useEffect(() => {
    if (lastCachedLifecycleStatusRef.current === cachedLifecycleStatus) return;
    lastCachedLifecycleStatusRef.current = cachedLifecycleStatus;
    if (cachedLifecycleStatus === undefined) return;
    statusSyncRef.current = { at: noteWorktreeStatusSync(), status: cachedLifecycleStatus };
    setWorktree((current) =>
      current && current.id === worktreeId && current.status !== cachedLifecycleStatus
        ? { ...current, status: cachedLifecycleStatus }
        : current
    );
  }, [cachedLifecycleStatus, worktreeId]);
  const [error, setError] = useState<string | null>(null);
  /**
   * Issue #2498: "the screen is stale and we are still trying".
   *
   * Distinct from `error`, which replaces the whole screen with ErrorDisplay
   * and is now reserved for a first load that produced nothing. Once a
   * worktree has been rendered, a failing poll only raises this flag (after
   * STALE_BANNER_FAILURE_THRESHOLD consecutive failures) so the screen — and
   * the composer draft in it — survives a tunnel.
   */
  const [isReconnecting, setIsReconnecting] = useState(false);
  /**
   * Issue #2498: the session expired (401, or the middleware's 307 to /login
   * that `fetch` transparently follows). Not an error the user can retry into
   * — it is a re-login, and it used to surface as the SyntaxError from parsing
   * the /login HTML ("Unexpected token <").
   */
  const [isAuthExpired, setIsAuthExpired] = useState(false);
  /**
   * Issue #4317 PR1 (`@/lib/handoff/page-registration`): this page's registration for the hand-off
   * dialog — a new identity per mount and per worktree (StrictMode's setup → cleanup → setup makes
   * two), apart from the opening's token. Its cleanup removes its own only. `null` until the
   * effect has run: the dialog is drawn but starts nothing meanwhile.
   */
  const [handoffRegistration, setHandoffRegistration] = useState<HandoffPageRegistration | null>(null);
  const handoffRegistrationRef = useRef<HandoffPageRegistration | null>(null);
  // Issue #4345 1c 再指示 1: registered in the layout phase, so before any passive effect of what the
  // page draws — on a cache hit the split's and the phone's first polls leave in the same commit, and
  // a request that left before the registration would be owned by none (its 401 never taken).
  // Children's layout effects run first, but none of them sends a request.
  useIsomorphicLayoutEffect(() => {
    const registration = registerHandoffPage(worktreeId);
    handoffRegistrationRef.current = registration;
    setHandoffRegistration(registration);
    return () => {
      unregisterHandoffPage(registration);
      if (handoffRegistrationRef.current === registration) handoffRegistrationRef.current = null;
    };
  }, [worktreeId]);
  /**
   * Issue #4317 PR1: the session's expiry as the registry holds it over the pages. A page mounted
   * while it is expired starts with its own `isAuthExpired` false (and its Retry sets it false
   * before reading); neither is a recovery. Only the current page's authenticated read clears it.
   */
  const handoffRegistry = useSyncExternalStore(subscribeHandoffRegistry, handoffRegistrySnapshot, handoffRegistrySnapshot);
  /**
   * Bumped at the end of every poll cycle (Issue #1816).
   *
   * Deliberately NOT in the polling effect's dependency array — it is an output
   * of the loop, not an input, and depending on it would restart the interval
   * on every tick.
   */
  const [pollTick, setPollTick] = useState(0);

  /**
   * Issue #2498: consecutive `fetchWorktree()` failures. A ref, not state: the
   * count itself is never rendered, and putting it in state would re-render
   * (and via `fetchWorktree`'s identity, restart the poll interval) on every
   * failed tick.
   */
  const detailFailureCountRef = useRef(0);
  /** Issue #2498: index into DETAIL_LOAD_RETRY_DELAYS_MS for the next retry. */
  const detailRetryAttemptRef = useRef(0);
  /** Issue #2498: the pending retry timer, so success and unmount can cancel it. */
  const detailRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Issue #2498: indirection so the retry timer always calls the current fetcher. */
  const fetchWorktreeRef = useRef<() => Promise<Worktree | null>>(async () => null);

  /**
   * Issue #2498: cancel a pending detail-load retry.
   *
   * Called on success (the ladder has done its job), on a worktree switch, and
   * on unmount, so a timer never fires against a screen that has moved on.
   */
  const cancelDetailRetry = useCallback(() => {
    if (detailRetryTimerRef.current !== null) {
      clearTimeout(detailRetryTimerRef.current);
      detailRetryTimerRef.current = null;
    }
  }, []);

  // Captured once at mount: whether the initial render was primed from cache.
  // Drives the loadInitialData loading guard so the background refresh on a
  // cache hit never flips the screen back to the loading indicator.
  const primedFromCacheRef = useRef(initialFromCache !== null);
  const [isInfoModalOpen, setIsInfoModalOpen] = useState(false);
  // Issue #438: File tabs state (replaces fileViewerPath for desktop)
  // Issue #683: B案 - [tabsState, tabsActions] tuple; tabsActions is stable across renders
  const [tabsState, tabsActions] = useFileTabs(worktreeId);
  // Mobile-only: file viewer path for modal display (desktop uses fileTabs)
  const [mobileFileViewerPath, setMobileFileViewerPath] = useState<string | null>(null);
  // Issue #3305: what the selection list on the polled agent's frame offers —
  // the phone's docked pad decides its controls from this (number keys, claude's
  // "this session only" beside "set as default", no `Enter` on a plan review).
  //
  // Read HERE, off the same `/current-output` response `isSelectionListActive`
  // comes from, because the pad stays up on the other tabs (History / Files /
  // Tools / Info), where no terminal tab is mounted to hold a frame. The frame
  // itself is still not kept (#736): only this reading is, and a poll that
  // repeats it keeps the previous object, so it re-renders nobody.
  //
  // It means something only beside the `isSelectionListActive` of the response
  // it was read from, and the pad reads it only while that flag is up — so it
  // is not reset on its own when the polled agent changes: the flag is, and the
  // next response writes both.
  const [selectionListReading, setSelectionListReading] = useState<SelectionListReading>(
    NO_SELECTION_LIST_READING,
  );
  // Issue #525: Per-agent auto-yes state management.
  // Issue #896: re-keyed by *instanceId* so each agent instance has its own
  // auto-yes state (the primary instance's id === its cliToolId, preserving the
  // previous cliTool-keyed behavior for single-instance worktrees).
  //
  // Issue #3723: `blockedByContract` — armed, but the contract running on the
  // instance says `autoYes.mode: off`. Written by the two auto-yes responses
  // that carry it (the whole-worktree GET and the toggle POST); the
  // current-output poll keeps it while the instance stays armed.
  // Issue #3823: `notAnswering` — armed, but the server answers nothing of the
  // instance's tool — is written and kept in the same three places.
  const [autoYesStateMap, setAutoYesStateMap] = useState<Map<string, AutoYesInstanceSummary>>(new Map());
  // Issue #501: Track last server-side auto-yes response timestamp for duplicate prevention
  const [lastServerResponseTimestamp, setLastServerResponseTimestamp] = useState<number | null>(null);
  // Issue #501: Track whether server-side auto-yes poller is active
  const [serverPollerActive, setServerPollerActive] = useState(false);
  // Issue #2870: the status API's `promptAnswerable` for the prompt on show.
  // Kept beside the reducer's prompt slice rather than in it — this poll is the
  // only writer, and it rewrites it on every prompt it shows.
  const [promptAnswerable, setPromptAnswerable] = useState<boolean | undefined>(undefined);
  // Issue #3397: whether Auto-Yes sent its Enter to the prompt on show
  // (`isAutoYesEnterSentToCurrentPrompt` over `autoYes.lastEnterFallback`).
  // Written and dropped exactly where `promptAnswerable` is.
  const [promptAutoYesEnterSent, setPromptAutoYesEnterSent] = useState(false);
  // Issue #3821: the server's decision about the prompt on show
  // (`autoYesDecision`); the phone's sheet is hidden under Auto-Yes only while
  // it says `answering`. Written and dropped exactly where `promptAnswerable` is.
  const [promptAutoYesDecision, setPromptAutoYesDecision] = useState<AutoYesDecisionPublished | undefined>(undefined);
  // Issue #473 / #1017 / #2592 / #2809 / #3179: what the phone's docked controls
  // (Navigate pad, prompt sheet, the composer's stop button and mode control)
  // need to know about the active agent's frame. One state rather than a
  // `useState` per fact (Issue #3304), so that going back to "nothing has
  // arrived" when the polled agent changes is one assignment of one shared list
  // and cannot leave a fact behind. See {@link ControllerPaneGateState}.
  const [paneGate, setPaneGate] = useState<ControllerPaneGateState>(
    CONTROLLER_PANE_GATE_NOTHING_ARRIVED,
  );
  // Issue #314: Track previous auto-yes enabled state for stop reason toast
  const prevAutoYesEnabledRef = useRef<boolean>(false);
  // Issue #314 / #499 Item 5: Pending stop reason toast (deferred until showToast is available)
  // Stores the actual stopReason value to determine toast level (info vs warning)
  const [pendingStopReason, setPendingStopReason] = useState<AutoYesStopReason | null>(null);
  // Issue #368: Selected agents state (initialized from API, drives terminal header tabs)
  const [selectedAgents, setSelectedAgents] = useState<CLIToolType[]>(getClientDefaultSelectedAgents);
  // Ref to access latest selectedAgents inside fetchWorktree without adding to useCallback deps
  const selectedAgentsRef = useRef(selectedAgents);
  selectedAgentsRef.current = selectedAgents;
  // Issue #2498: `fetchWorktree` has to know whether the screen already holds a
  // worktree (stale-but-usable) or nothing at all (first load). Read through a
  // ref so the callback keeps its `[worktreeId]` identity — depending on
  // `worktree` would rebuild it on every poll and restart the poll interval.
  const worktreeRef = useRef<Worktree | null>(worktree);
  worktreeRef.current = worktree;
  // Issue #869: Agent instance roster (PC). Drives the instance tabs / split
  // selectors. Decoupled from selectedAgents server-side; seeded from the
  // default selection until the worktree's agentInstances arrive from the API.
  const [agentInstances, setAgentInstances] = useState<AgentInstance[]>(
    () => agentInstancesFromSelectedAgents(getClientDefaultSelectedAgents()),
  );
  const agentInstancesRef = useRef(agentInstances);
  agentInstancesRef.current = agentInstances;
  // Issue #4133: a poll answer can arrive after a newer one, or after a save, and
  // `rosterRevision` is a hash, which says nothing about which is newer. So the order
  // requests left in, and the saves taken since each one left, decide.
  // Issue #4145: the order decides for the whole detail answer, not the roster alone.
  // Each save has its own generation, because a save of one thing says nothing about
  // the rest of an answer that left before it.
  const detailRequestSeqRef = useRef(0);
  const detailAdoptedSeqRef = useRef(0);
  const rosterSaveGenerationRef = useRef(0);
  const recordSaveGenerationRef = useRef(0);
  const vibeLocalSaveGenerationRef = useRef(0);
  // Issue #4145: the worktree on screen. The screen keeps this instance across a switch
  // (page.tsx sets no key), so an operation begun for the previous worktree is still
  // running and its callbacks still hold that id. What it finishes compares against this
  // before it touches the screen, or the shared generations and sequence above.
  const worktreeIdRef = useRef(worktreeId);
  worktreeIdRef.current = worktreeId;
  // Issue #898: which worktreeId the current `agentInstances` roster was loaded
  // for. `null` until the first real roster arrives. Until it equals the active
  // `worktreeId`, the roster in hand is the transient seed/default (or a
  // previous worktree's roster right after a sidebar switch), which lacks alias
  // instances (claude-2). `rosterReady` gates the terminal-split reconcile so it
  // never evicts persisted aliases against that incomplete roster.
  const [rosterWorktreeId, setRosterWorktreeId] = useState<string | null>(null);
  const rosterReady = rosterWorktreeId === worktreeId;
  // Issue #4034: the worktree whose detail request has failed
  // STALE_BANNER_FAILURE_THRESHOLD times in a row. While its roster is still
  // missing, the seed is all there is to show, so the active instance reads as
  // the seed's first (see the reconcile effect) instead of staying on an id the
  // screen does not display.
  const [rosterFailedWorktreeId, setRosterFailedWorktreeId] = useState<string | null>(null);
  const rosterFetchFailing = rosterFailedWorktreeId === worktreeId;
  // True while `activeInstanceId` is that fallback and not the saved value.
  const rosterFallbackActiveRef = useRef(false);
  // Issue #368: Vibe-local Ollama model state (initialized from API)
  const [vibeLocalModel, setVibeLocalModel] = useState<string | null>(null);
  // Issue #374: Vibe-local context window state (initialized from API)
  const [vibeLocalContextWindow, setVibeLocalContextWindow] = useState<number | null>(null);
  // Issue #4: CLI tool tab state - restored from localStorage or fallback to selectedAgents[0]
  const [activeCliTab, setActiveCliTabRaw] = useState<CLIToolType>(() => {
    try {
      const saved = window.localStorage.getItem(ACTIVE_CLI_TAB_STORAGE_KEY_PREFIX + worktreeId);
      if (saved && isCliToolType(saved)) {
        return saved;
      }
    } catch { /* localStorage unavailable (SSR) */ }
    return getClientDefaultSelectedAgents()[0];
  });
  // Wrapper: persist activeCliTab to localStorage on change
  const setActiveCliTab = useCallback((tool: CLIToolType) => {
    setActiveCliTabRaw(tool);
    try {
      window.localStorage.setItem(ACTIVE_CLI_TAB_STORAGE_KEY_PREFIX + worktreeId, tool);
    } catch { /* localStorage unavailable */ }
  }, [worktreeId]);
  // Issue #4: Ref to avoid polling callback recreation on tab switch
  const activeCliTabRef = useRef<CLIToolType>(activeCliTab);
  activeCliTabRef.current = activeCliTab;
  // Issue #869: active agent *instance* (PC). The instance is the tab/split
  // identity; `activeCliTab` is kept in sync with the active instance's CLI tool
  // (cliTool-keyed concerns — auto-yes, status, kill — stay keyed on it).
  const [activeInstanceId, setActiveInstanceIdRaw] = useState<string>(() => {
    try {
      const saved = window.localStorage.getItem(ACTIVE_INSTANCE_STORAGE_KEY_PREFIX + worktreeId);
      if (saved && isValidInstanceId(saved)) {
        return saved;
      }
      // Migration: legacy key stored a bare CLI tool id (== primary instance id).
      const legacy = window.localStorage.getItem(ACTIVE_CLI_TAB_STORAGE_KEY_PREFIX + worktreeId);
      if (legacy && isCliToolType(legacy)) {
        return legacy;
      }
    } catch { /* localStorage unavailable (SSR) */ }
    return getClientDefaultSelectedAgents()[0];
  });
  // Wrapper: persist activeInstanceId AND sync activeCliTab from the instance's
  // CLI tool so cliTool-keyed concerns follow the active instance.
  const setActiveInstanceId = useCallback((instanceId: string) => {
    setActiveInstanceIdRaw(instanceId);
    try {
      window.localStorage.setItem(ACTIVE_INSTANCE_STORAGE_KEY_PREFIX + worktreeId, instanceId);
    } catch { /* localStorage unavailable */ }
    const inst = agentInstancesRef.current.find(i => i.id === instanceId);
    if (inst) {
      setActiveCliTab(inst.cliTool);
    }
  }, [worktreeId, setActiveCliTab]);
  const activeInstanceIdRef = useRef<string>(activeInstanceId);
  activeInstanceIdRef.current = activeInstanceId;
  // Issue #597: Latest-request guards prevent stale async responses from older
  // polls/tab switches from overwriting the active CLI tab state.
  const latestMessagesRequestIdRef = useRef(0);
  const latestCurrentOutputRequestIdRef = useRef(0);
  // Issue #5036: the mark on what this screen's own read keeps while tmux does
  // not answer, and its time. The phone's question sheet draws it.
  const {
    screenUnreadable: promptScreenUnreadable,
    ask: askScreen,
    answered: screenAnswered,
    applied: screenApplied,
    unreadable: screenNotRead,
    writeOff: writeOffScreenAsks,
    reset: resetScreenMark,
  } = useScreenUnreadable();
  // Issue #902: Latest-request guard for the bulk per-instance auto-yes refetch
  // so a slow reply for worktree A can't pollute worktree B's map during rapid
  // A→B→A navigation (newest reply wins; the server is the source of truth).
  // Issue #3723: a successful toggle POST advances it too, so a GET begun
  // before the toggle cannot overwrite what the POST answered.
  const latestAutoYesRequestIdRef = useRef(0);
  // Issue #525/#896: Derive the active instance's auto-yes state from the
  // per-instance map (keyed by activeInstanceId; primary instance id === cliToolId).
  const autoYesEnabled = autoYesStateMap.get(activeInstanceId)?.enabled ?? false;
  const autoYesExpiresAt = autoYesStateMap.get(activeInstanceId)?.expiresAt ?? null;
  const autoYesBlockedByContract = autoYesStateMap.get(activeInstanceId)?.blockedByContract === true;
  // Issue #3823: armed, but the server answers nothing of the active instance's tool.
  const autoYesNotAnswering = autoYesStateMap.get(activeInstanceId)?.notAnswering;
  // Issue #3730: OFF because the last server restart released the grant.
  const autoYesReleasedByRestart = isReleasedByRestart(autoYesStateMap.get(activeInstanceId));
  // Issue #3863: the active instance's answer mode; undefined when off or unknown.
  const autoYesAnswerMode = autoYesStateMap.get(activeInstanceId)?.answerMode;
  // Issue #3723: gates the contract re-read below.
  const anyAutoYesEnabled = useMemo(
    () => Array.from(autoYesStateMap.values()).some((entry) => entry.enabled),
    [autoYesStateMap],
  );
  // Issue #3730: a restart notice on any instance (primary or alias). It ends
  // at the released grant's deadline on the server, and only the whole-worktree
  // re-read below brings that end to an alias — the current-output poll on PC
  // is about the primary alone.
  const anyAutoYesReleasedByRestart = useMemo(
    () => Array.from(autoYesStateMap.values()).some((entry) => isReleasedByRestart(entry)),
    [autoYesStateMap],
  );
  // Trigger to refresh FileTreeView after file operations
  const [fileTreeRefresh, setFileTreeRefresh] = useState(0);

  // [Issue #646] NewFileDialog state
  const [showNewFileDialog, setShowNewFileDialog] = useState(false);
  const [newFileParentPath, setNewFileParentPath] = useState('');

  // Issue #727: Activity Bar + History pane state (PC)
  // Issue #858: persisted per-worktree so the open/closed state no longer
  // leaks across branch (worktree) switches.
  const {
    active: activeActivity,
    setActive: setActiveActivity,
    toggle: toggleActivity,
  } = useActivityBarState(worktreeId);
  // Issue #744: the top-level History column was removed on PC (History moved
  // into each terminal split), so `WorktreeDetailRefactored` no longer needs a
  // `useHistoryPaneState` instance. Each `TerminalSplitPaneContent` owns its
  // own instance for the split-internal History visibility/width.

  // [Issue #888] File-tree external-change detection was moved INTO
  // FileTreeView (it now covers the root + every expanded subdirectory, not
  // just the root). The controller only retains `fileTreeRefresh` to force an
  // explicit refresh after local file operations (create/rename/delete/upload).

  // [Issue #447 / #168 / #725 / #701] History pane filter/display state.
  // Issue #923: extracted to the useHistoryFilters hook (former inline state +
  // localStorage-synced handlers). The hook owns the filter values; the ref
  // mirrors below (read by fetchMessages to stay a stable closure) and the
  // re-fetch-on-change effects remain here as part of the fetch/polling concern.
  const {
    historySubTab,
    setHistorySubTab,
    showArchived,
    handleShowArchivedChange,
    historyUserOnly,
    handleHistoryUserOnlyChange,
    historyDisplayLimit,
    handleHistoryDisplayLimitChange,
  } = useHistoryFilters();
  // Ref mirrors so fetchMessages reads the latest filter values without being
  // recreated on toggle (kept local: refs from a hook return would trip
  // react-hooks/exhaustive-deps since ESLint can't see them as stable).
  const showArchivedRef = useRef(showArchived);
  useEffect(() => {
    showArchivedRef.current = showArchived;
  }, [showArchived]);
  const historyDisplayLimitRef = useRef(historyDisplayLimit);
  useEffect(() => {
    historyDisplayLimitRef.current = historyDisplayLimit;
  }, [historyDisplayLimit]);

  // Issue #2065: seed the client-side mirror of the server-wide default agent
  // list. The four fallbacks above are `useState` initializers, so this cannot
  // affect the mount that starts the fetch — that is what the seed is FOR: the
  // module store outlives the component, so the next worktree opened in this tab
  // seeds its tabs from the setting rather than from the constant. The worktree
  // payload itself (`data.selectedAgents`, resolved server-side) still corrects
  // this mount a moment later, so nothing here is load-bearing for correctness.
  useEffect(() => {
    void ensureClientDefaultSelectedAgents();
  }, []);

  // [Issue #485 / #728 / #744] Pending insert text state (history/memo -> input).
  // Issue #755: extracted to the usePendingInsertText hook (former inline state +
  // handlers). The hook owns pendingInsertTextMap + focusedSplitIndex +
  // setFocusedSplitIndex and exposes stable-reference handlers.
  const {
    pendingInsertTextMap,
    pendingInsertText,
    setFocusedSplitIndex,
    handleInsertToMessage,
    handleInsertToSplit,
    handleInsertConsumed,
    handleInsertConsumedSingle,
  } = usePendingInsertText();

  // [Issue #447] Diff content for right pane display (PC only).
  // Issue #923: extracted to the useDiffViewerState hook (state + open/close
  // handlers). handleDiffSelect no-ops on mobile, so isMobile is passed in.
  const {
    diffContent,
    diffFilePath,
    handleDiffSelect,
    handleCloseDiff,
  } = useDiffViewerState(isMobile);

  // [Issue #21] File search state
  // Issue #4345 1c: the search's 401 reaches the gateway, owned by this page's registration.
  const fileSearch = useFileSearch({ worktreeId, handoffOwner: handoffRegistrationRef });

  // Track if initial load has completed to prevent re-triggering
  const initialLoadCompletedRef = useRef(false);

  // Issue #131: Track previous worktreeId to detect worktree changes
  const prevWorktreeIdRef = useRef<string | undefined>(worktreeId);

  // Issue #131: Reset state when worktreeId changes (worktree switching)
  // This prevents stale messages from previous worktree causing scroll issues
  useEffect(() => {
    if (prevWorktreeIdRef.current !== worktreeId) {
      // Clear messages immediately to prevent scroll animation on stale data
      actions.clearMessages();
      // Issue #3304: the previous worktree's agent is not this one's, whatever
      // tool tab the two share. Its prompt and frame facts go back to "nothing
      // has arrived"; the initial load below fetches this worktree's.
      actions.clearPrompt();
      setPaneGate(CONTROLLER_PANE_GATE_NOTHING_ARRIVED);
      // Issue #5036: the mark and the time were the previous worktree's.
      resetScreenMark();
      // Reset initial load flag to trigger fresh data fetch
      initialLoadCompletedRef.current = false;
      // Issue #736: terminal output reset is handled by the mobile terminal
      // tab's useTerminalPanePolling (self-resets on worktreeId change).
      // Issue #902 (案2): discard the previous worktree's per-instance auto-yes
      // map so B's values can never bleed onto A's same-named keys (e.g.
      // "claude") during the transition. The 案1 bulk refetch below repopulates
      // the map from the server an instant later (primary AND alias).
      setAutoYesStateMap(new Map());
      // Issue #2498: the previous branch's failure history says nothing about
      // this one. Drop the counters, disarm its ladder, and clear the stale
      // banner so the new screen starts from a clean verdict.
      detailFailureCountRef.current = 0;
      detailRetryAttemptRef.current = 0;
      cancelDetailRetry();
      setIsReconnecting(false);
      setRosterFailedWorktreeId(null);
      // Issue #4145: what is in flight now asks about the previous worktree. Its
      // answer, or its failure, says nothing about this one.
      detailAdoptedSeqRef.current = detailRequestSeqRef.current;
      // Update ref for next comparison
      prevWorktreeIdRef.current = worktreeId;
    }
  }, [worktreeId, actions, cancelDetailRetry, resetScreenMark]);

  // ========================================================================
  // API Fetch Functions
  // ========================================================================

  /** Fetch worktree metadata */
  const fetchWorktree = useCallback(async (): Promise<Worktree | null> => {
    // Issue #3594: note where saves and list syncs stood when this request
    // left, so its reply cannot put back a status changed in the meantime.
    const statusGeneration = currentWorktreeStatusGeneration();
    const requestSeq = ++detailRequestSeqRef.current;
    // Issue #4317 PR1 (再指示 1) / #4345 1a: the registration this read started under and its place in
    // that registration's one order across entries (the gateway). Its answer reports the session's
    // state for that registration only — taken while it is still the current one, never for the
    // registration current when it answers (StrictMode's second setup, a page made again) — and is
    // taken in that order, apart from `requestSeq` (the order of the detail answers' data).
    const authRequest = beginHandoffPageRequest(handoffRegistrationRef.current);
    const rosterSaveGeneration = rosterSaveGenerationRef.current;
    const recordSaveGeneration = recordSaveGenerationRef.current;
    const vibeLocalSaveGeneration = vibeLocalSaveGenerationRef.current;
    try {
      const response = await fetchApiResponse(`/api/worktrees/${worktreeId}`, POLL_REQUEST_OPTIONS);
      // Issue #4345 1a: the 401 (or the redirect to /login) reaches the registry before anything
      // below folds the status into an error — and before the returns for an answer of another
      // worktree or older than one taken: whether it is taken is the registry's order, not the data's.
      reportHandoffPageResponse(authRequest, response);
      // Issue #2498: an expired session resolves as the /login HTML page with
      // status 200 — `fetch` transparently follows the middleware's 307 — so
      // `response.json()` threw a SyntaxError that reached the user as
      // "Unexpected token <". Both guards come from api-client, so this call
      // site and `fetchApi` (and useWorktreesCache) reject exactly the same
      // responses; the 401 they raise is routed to re-login in the catch.
      const redirectError = detectAuthRedirect(response);
      if (redirectError) {
        throw redirectError;
      }
      if (!response.ok) {
        throw new ApiError(`Failed to fetch worktree: ${response.status}`, response.status);
      }
      const formatError = detectNonJsonBody(response);
      if (formatError) {
        throw formatError;
      }
      const fetched: Worktree = await response.json();
      // Issue #4317 PR1 / #4345 1a: an authenticated read started under the current registration —
      // the only recovery. Taken by the registry in the gateway's order (an older read's success
      // after a newer 401 of any entry moves nothing), so reported before the returns below.
      reportHandoffPageAuthenticated(authRequest);
      // Issue #4145: asked by the previous worktree's code after the switch (a kill or a
      // retry finishing). The sequence cannot tell: it left after everything else. Null,
      // so that code does not go on to read the rest for this screen.
      if (worktreeId !== worktreeIdRef.current) {
        return null;
      }
      // Issue #4145: older than an answer already taken, so it has nothing to add:
      // not to the screen, and not to the failure verdicts, which that answer cleared.
      if (requestSeq <= detailAdoptedSeqRef.current) {
        return fetched;
      }
      detailAdoptedSeqRef.current = requestSeq;
      // Issue #3594: a status saved (from any row's "…" or Info) or taken from
      // the list after this request started is newer than what the reply read;
      // between those two, the later one wins.
      const status = resolveWorktreeStatusEvents(
        worktreeId,
        fetched.status,
        statusGeneration,
        statusSyncRef.current
      );
      const data = status === fetched.status ? fetched : { ...fetched, status };
      // Issue #4145: Info saved after this request left; the save is newer.
      if (recordSaveGeneration === recordSaveGenerationRef.current) {
        setWorktree(data);
      }
      // Skip setState when value is unchanged to prevent unnecessary re-renders
      if (data.selectedAgents) {
        const current = selectedAgentsRef.current;
        const isSame = data.selectedAgents.length === current.length &&
          data.selectedAgents.every((v: string, i: number) => v === current[i]);
        if (!isSame) {
          setSelectedAgents(data.selectedAgents);
        }
      }
      // Issue #869: sync the agent instance roster (GET always returns it,
      // falling back to a selectedAgents-derived primary set server-side).
      // Issue #4133: an answer from before a save is ignored. What it would have
      // confirmed, the save has. (An older answer did not get this far: #4145.)
      if (
        data.agentInstances &&
        rosterSaveGeneration === rosterSaveGenerationRef.current
      ) {
        const current = agentInstancesRef.current;
        const next = data.agentInstances;
        const isSame = next.length === current.length &&
          next.every((inst, i) =>
            inst.id === current[i].id &&
            inst.cliTool === current[i].cliTool &&
            inst.alias === current[i].alias);
        if (!isSame) {
          setAgentInstances(next);
        }
        // Issue #898: the real roster for THIS worktree is now confirmed (even
        // when unchanged), so terminal-split reconcile may run. A response for a
        // previous worktree did not get this far (#4145), so `rosterReady` stays
        // false until the active worktree's roster arrives.
        setRosterWorktreeId(worktreeId);
      }
      // Issue #4145: both are saved by the same pane; an answer from before either
      // save is ignored for both, and the next poll brings the one not saved.
      if (vibeLocalSaveGeneration === vibeLocalSaveGenerationRef.current) {
        // Issue #368: Sync vibeLocalModel from API response
        if ('vibeLocalModel' in data) {
          setVibeLocalModel(data.vibeLocalModel ?? null);
        }
        // Issue #374: Sync vibeLocalContextWindow from API response
        if ('vibeLocalContextWindow' in data) {
          setVibeLocalContextWindow(data.vibeLocalContextWindow ?? null);
        }
      }
      // Issue #2498: one success ends every failure verdict at once, with no
      // user action — this is what makes the screen come back on its own when
      // the signal does. Each setState is a no-op (React bails on an identical
      // value) on the overwhelmingly common already-healthy tick.
      detailFailureCountRef.current = 0;
      detailRetryAttemptRef.current = 0;
      setRosterFailedWorktreeId(null);
      cancelDetailRetry();
      setIsReconnecting(false);
      setIsAuthExpired(false);
      setError(null);
      return data;
    } catch (err) {
      // Issue #4145: a request older than an answer already taken failing late, or one
      // for the previous worktree, says nothing about now, and must not count toward
      // the stale banner.
      if (worktreeId !== worktreeIdRef.current || requestSeq <= detailAdoptedSeqRef.current) {
        return null;
      }
      const message = err instanceof Error ? err.message : 'Unknown error';
      const status = err instanceof ApiError ? err.status : 0;
      detailFailureCountRef.current += 1;
      if (detailFailureCountRef.current >= STALE_BANNER_FAILURE_THRESHOLD) {
        setRosterFailedWorktreeId(worktreeId);
      }

      // Issue #2498: session expiry is a re-login, not a retryable error.
      // Branch first so the raw parse message never reaches the screen.
      if (status === 401) {
        // Issue #4317 PR1 (再指示 2): the 401 is taken in the order the reads left, as a success
        // is — an older read answering 200 afterwards moves neither this page nor the registry.
        detailAdoptedSeqRef.current = requestSeq;
        setIsAuthExpired(true);
        // Issue #4317 PR1: held over the pages (a page made next starts with its own false) — reported
        // by the gateway when the response arrived (#4345 1a).
        setIsReconnecting(false);
        setError(null);
        return null;
      }

      // Issue #2498: a poll that fails while a worktree is already on screen
      // means the screen is stale, not broken. Keep rendering it — the
      // composer draft lives in that tree — and say so only after
      // STALE_BANNER_FAILURE_THRESHOLD consecutive failures. The poll below no
      // longer stops on failure, so recovery needs no user action.
      if (worktreeRef.current !== null) {
        if (detailFailureCountRef.current >= STALE_BANNER_FAILURE_THRESHOLD) {
          setIsReconnecting(true);
        }
        console.error('[WorktreeDetailRefactored] Error fetching worktree:', err);
        return null;
      }

      // First load with nothing to show: the full-screen error + Retry button
      // stays exactly as before. What is new is that it also retries itself on
      // the bounded ladder, so a screen opened during a blip recovers without
      // the user finding the button.
      setError(message);
      const attempt = detailRetryAttemptRef.current;
      if (attempt < DETAIL_LOAD_RETRY_DELAYS_MS.length) {
        detailRetryAttemptRef.current = attempt + 1;
        cancelDetailRetry();
        detailRetryTimerRef.current = setTimeout(() => {
          detailRetryTimerRef.current = null;
          void fetchWorktreeRef.current();
        }, DETAIL_LOAD_RETRY_DELAYS_MS[attempt]);
      }
      return null;
    }
  }, [worktreeId, cancelDetailRetry]);

  // The ladder's timer calls through a ref so the scheduled callback always
  // runs the current `fetchWorktree` without making `fetchWorktree` depend on
  // itself (same shape as `refreshRef` in useWorktreesCache).
  fetchWorktreeRef.current = fetchWorktree;

  /** Fetch message history for the worktree */
  // Issue #4: Use ref for activeCliTab to avoid callback recreation on tab switch
  const fetchMessages = useCallback(async (): Promise<void> => {
    // Issue #4145: asked by the previous worktree's code after the switch. Leaving
    // would also take the latest request id from what this screen is waiting for.
    if (worktreeId !== worktreeIdRef.current) return;
    const requestedCliTool = activeCliTabRef.current;
    // Issue #874: on mobile the History tab follows the active agent *instance*
    // (tabs are instance-based). Add `instance` only on mobile so PC requests
    // stay byte-for-byte identical (PC History is per-split, keyed elsewhere).
    const onMobile = isMobileRef.current;
    const requestedInstance = activeInstanceIdRef.current;
    const requestId = ++latestMessagesRequestIdRef.current;
    const isStale = (): boolean =>
      latestMessagesRequestIdRef.current !== requestId ||
      activeCliTabRef.current !== requestedCliTool ||
      (onMobile && activeInstanceIdRef.current !== requestedInstance);
    try {
      // Issue #1407: History renders conversation-pair cards, so count the limit in
      // pairs (turns) rather than raw rows (see useSplitMessages).
      const params = new URLSearchParams({ cliTool: requestedCliTool, unit: 'pairs' });
      if (onMobile) {
        params.set('instance', requestedInstance);
      }
      if (showArchivedRef.current) {
        params.set('includeArchived', 'true');
      }
      // Issue #701: include user-selected history display limit
      params.set('limit', String(historyDisplayLimitRef.current));
      // Issue #4345 1c: owned by the registration this read left under, numbered in its one order
      // across entries (not `requestId`, this poller's own), reported before the status is an Error.
      const reportAuth = beginHandoffPageResponseReport(handoffRegistrationRef);
      const response = await fetchApiResponse(
        `/api/worktrees/${worktreeId}/messages?${params.toString()}`,
        POLL_REQUEST_OPTIONS,
      );
      reportAuth?.(response);
      if (!response.ok) {
        throw new Error(`Failed to fetch messages: ${response.status}`);
      }
      const data: ChatMessage[] = await response.json();
      if (isStale()) {
        return;
      }
      actions.setMessages(parseMessageTimestamps(data));
    } catch (err) {
      if (isStale()) {
        return;
      }
      console.error('[WorktreeDetailRefactored] Error fetching messages:', err);
    }
  }, [worktreeId, actions]);

  /** Fetch current terminal output and prompt status */
  // Issue #4: Use ref for activeCliTab to avoid callback recreation on tab switch
  const fetchCurrentOutput = useCallback(async (): Promise<void> => {
    // Issue #4145: see fetchMessages (a prompt answered just before the switch).
    if (worktreeId !== worktreeIdRef.current) return;
    const requestedCliTool = activeCliTabRef.current;
    // Issue #874: mobile-gate the instance selector (see fetchMessages). PC keeps
    // the cliTool-keyed parent poll byte-identical; the mobile terminal tab and
    // History follow the active instance.
    const onMobile = isMobileRef.current;
    const requestedInstance = activeInstanceIdRef.current;
    const requestId = ++latestCurrentOutputRequestIdRef.current;
    const isStale = (): boolean =>
      latestCurrentOutputRequestIdRef.current !== requestId ||
      activeCliTabRef.current !== requestedCliTool ||
      (onMobile && activeInstanceIdRef.current !== requestedInstance);
    const screenAsk = askScreen();
    try {
      const outputUrl = onMobile
        ? `/api/worktrees/${worktreeId}/current-output?cliTool=${requestedCliTool}&instance=${encodeURIComponent(requestedInstance)}`
        : `/api/worktrees/${worktreeId}/current-output?cliTool=${requestedCliTool}`;
      // Issue #4345 1c: see fetchMessages (reported before the 409 body is read or the return).
      const reportAuth = beginHandoffPageResponseReport(handoffRegistrationRef);
      const response = await fetchApiResponse(outputUrl, POLL_REQUEST_OPTIONS);
      reportAuth?.(response);
      screenAnswered(screenAsk);
      if (!response.ok) {
        // Issue #5036: tmux could not be asked. Mark what is kept; change nothing
        // else. NOT `isStale`: `useScreenUnreadable` says which 503 is too old,
        // and this one is only dropped here for another target.
        if (await isUnreadableResponse(response)) {
          if (
            worktreeId === worktreeIdRef.current &&
            activeCliTabRef.current === requestedCliTool &&
            (!onMobile || activeInstanceIdRef.current === requestedInstance)
          ) {
            screenNotRead(screenAsk);
          }
          return;
        }
        // Issue #3334: the one refusal that will not go away on the next poll —
        // the session under this name is another CommandMate server's (#2865).
        // Returning left the last prompt sheet and selection-list pad of the
        // session that WAS ours on screen, over a session no answer can reach
        // (the routes refuse it). Same verdict the pane hook draws from the
        // same 409: nothing of ours is waiting.
        if (
          response.status === 409
          && (await isForeignSessionResponse(response))
          && !isStale()
        ) {
          screenApplied();
          actions.clearPrompt();
          setPromptAnswerable(undefined);
          setPromptAutoYesEnterSent(false);
          setPromptAutoYesDecision(undefined);
          setSelectionListReading(NO_SELECTION_LIST_READING);
          setPaneGate(CONTROLLER_PANE_GATE_NOTHING_ARRIVED);
        }
        return;
      }
      const data: CurrentOutputResponse = await response.json();
      if (isStale()) {
        return;
      }
      if (data.cliToolId && data.cliToolId !== requestedCliTool) {
        return;
      }

      // Issue #5036
      screenApplied();

      // Issue #736: terminal output/isActive/isThinking are no longer mirrored
      // into a reducer slice. The mobile terminal tab owns its own
      // `useTerminalPanePolling` instance (like the PC split panes, #728); this
      // parent poll only keeps prompt / selection-list / Auto-Yes state in sync.

      // Issue #3305: the selection list's reading, from the frame this response
      // carries — `fullOutput`, the one the pane hook publishes as
      // `terminal.output` and the chat surface's card and the PC footer read, so
      // all three decide from the same rows. Only while this response says a
      // selection list is up: the pad that reads it is drawn on that flag, and
      // any other frame's numbered rows are not options.
      const nextSelectionListReading = data.isSelectionListActive
        ? readSelectionListFrame(data.fullOutput ?? data.realtimeSnippet)
        : NO_SELECTION_LIST_READING;
      setSelectionListReading(prev =>
        isSameSelectionListReading(prev, nextSelectionListReading) ? prev : nextSelectionListReading,
      );

      // Handle prompt state transitions
      if (data.isPromptWaiting && data.promptData) {
        actions.showPrompt(data.promptData, `prompt-${Date.now()}`);
        setPromptAnswerable(data.promptAnswerable);
        setPromptAutoYesEnterSent(isAutoYesEnterSentToCurrentPrompt(data.autoYes?.lastEnterFallback));
        // One delivery path (this poll, with its stale-response guard), so
        // the response's own value; absent from an older server.
        setPromptAutoYesDecision(data.autoYesDecision);
      } else if (!data.isPromptWaiting && state.prompt.visible) {
        actions.clearPrompt();
      }

      const nextPaneGate: ControllerPaneGateState = {
        // Issue #473: Update selection list state from server
        isSelectionListActive: data.isSelectionListActive ?? false,
        // Issue #1017: Update Codex pager/edit-previous mode from server
        isPagerActive: data.isPagerActive ?? false,
        // Issue #2809: read with the function the chat surface's card uses.
        offersPlanApprove:
          readSelectionListShape(data.realtimeSnippet || data.fullOutput).offersPlanApprove,
        // Issue #3758: only while this response says a selection list is up —
        // the frame `nextSelectionListReading` above is read from.
        isTrustConfirmationActive:
          (data.isSelectionListActive ?? false)
          && isTrustConfirmationFrame(data.fullOutput ?? data.realtimeSnippet, requestedCliTool),
        // Issue #2592: the mode itself and the three remaining gate inputs.
        // Absent fields read as "nothing is on screen" / "no frame has landed",
        // which is what every other flag above already does — and `agentMode`
        // falls back to `unknown` rather than to a mode, because a server that
        // does not publish it has told us nothing (see AGENT_MODE_UNKNOWN).
        isDismissablePanelActive: data.isDismissablePanelActive ?? false,
        isUnclassifiedActive: data.isUnclassifiedActive ?? false,
        sessionStatus: data.sessionStatus ?? '',
        agentMode: data.agentMode ?? AGENT_MODE_UNKNOWN,
        startingSince: typeof data.startingSince === 'number' ? data.startingSince : null,
      };
      // A poll that repeats the previous answer keeps the previous object, so it
      // re-renders nobody — what the per-fact `useState`s this replaced did.
      setPaneGate(prev => (isSamePaneGateState(prev, nextPaneGate) ? prev : nextPaneGate));

      // Issue #501: Update last server response timestamp for useAutoYes duplicate prevention
      setLastServerResponseTimestamp(data.lastServerResponseTimestamp ?? null);
      setServerPollerActive(data.serverPollerActive ?? false);

      // Update auto-yes state from server (Issue #314: stopReason tracking,
      // Issue #525: per-agent, Issue #896: per-instance).
      // PC keeps the parent poll byte-identical (no `instance` param) so the
      // server resolves the PRIMARY instance, whose id === requestedCliTool.
      // Mobile sends `instance`, so the response is the requested instance's state.
      if (data.autoYes) {
        const wasEnabled = prevAutoYesEnabledRef.current;
        const autoYes = data.autoYes;
        const seedInstanceId = onMobile ? requestedInstance : requestedCliTool;
        setAutoYesStateMap(prev => {
          const next = new Map(prev);
          // Issue #3723: this poll does not carry the contract verdict, so the
          // last one read is kept for as long as the instance stays armed.
          const blocked = autoYes.enabled && prev.get(seedInstanceId)?.blockedByContract === true;
          // Issue #3823: nor does it carry why nothing is answered.
          const notAnswering = autoYes.enabled ? prev.get(seedInstanceId)?.notAnswering : undefined;
          // Issue #3863: the poll names the answer mode beside `autoYes` while
          // the session runs and Auto-Yes is on. When it does not (a stopped
          // session, an older server), the mode last read for this armed
          // instance is kept — never assumed `recommended`.
          const answerMode = !autoYes.enabled
            ? undefined
            : isAutoYesAnswerMode(data.autoYesAnswerMode)
              ? data.autoYesAnswerMode
              : prev.get(seedInstanceId)?.answerMode;
          next.set(seedInstanceId, {
            enabled: autoYes.enabled,
            expiresAt: autoYes.expiresAt,
            ...(blocked ? { blockedByContract: true } : {}),
            ...(notAnswering ? { notAnswering } : {}),
            ...(answerMode ? { answerMode } : {}),
            // Issue #3730: this poll carries the full stop reason, so the
            // restart notice the whole-worktree GET seeded survives it — and
            // goes when the server stops reporting it.
            ...(!autoYes.enabled && autoYes.stopReason === 'server-restart'
              ? { stopReason: 'server-restart' as const }
              : {}),
          });
          return next;
        });
        prevAutoYesEnabledRef.current = autoYes.enabled;

        // Issue #314 / #499 Item 5: Detect stop condition match or consecutive error (enabled -> disabled transition)
        if (wasEnabled && !data.autoYes.enabled &&
            (data.autoYes.stopReason === 'stop_pattern_matched' || data.autoYes.stopReason === 'consecutive_errors')) {
          setPendingStopReason(data.autoYes.stopReason);
        }
      }
    } catch (err) {
      if (isStale()) {
        return;
      }
      console.error('[WorktreeDetailRefactored] Error fetching current output:', err);
    }
  }, [worktreeId, actions, state.prompt.visible, askScreen, screenAnswered, screenApplied, screenNotRead]);

  /**
   * Issue #902: Re-fetch the FULL per-instance auto-yes map in one request.
   *
   * Root cause of the reset-on-return bug: the only UI re-seed path for auto-yes
   * was the `current-output` poll, whose PC variant carries no `instance` query
   * param and therefore re-seeds ONLY the primary instance (the server resolves
   * `resolvedInstanceId === cliToolId`). After a sidebar branch switch and back,
   * ALIAS instances (e.g. `claude-2`) had no re-seed path and stayed stuck OFF,
   * while primary merely flickered until the next poll.
   *
   * This calls the existing (previously unused) GET `/api/worktrees/:id/auto-yes`
   * with no `cliToolId`, which returns the full `instances` map, and reflects it
   * into `autoYesStateMap` wholesale so primary AND alias instances are restored
   * to the server's truth at once. The latest-request guard drops replies from
   * older worktrees (rapid A→B→A) so a slow A reply can't pollute B's map.
   */
  const fetchAutoYesStates = useCallback(async (): Promise<void> => {
    // Issue #4145: see fetchMessages.
    if (worktreeId !== worktreeIdRef.current) return;
    const requestId = ++latestAutoYesRequestIdRef.current;
    try {
      // Issue #4345 1c: see fetchMessages (reported before the non-2xx return).
      const reportAuth = beginHandoffPageResponseReport(handoffRegistrationRef);
      const response = await fetchApiResponse(`/api/worktrees/${worktreeId}/auto-yes`, POLL_REQUEST_OPTIONS);
      reportAuth?.(response);
      if (!response.ok) return;
      const data = await response.json();
      // Latest-request guard: only the newest refetch may write the map.
      if (latestAutoYesRequestIdRef.current !== requestId) return;
      const instances = data?.instances;
      if (!instances || typeof instances !== 'object') return;
      // Issue #3863: each enabled instance's answer mode, beside `instances`
      // (whose entries keep their shape). A server older than the map sends
      // none: the mode is unknown and nothing is shown.
      const answerModes: Record<string, unknown> =
        data.answerModeByInstance && typeof data.answerModeByInstance === 'object'
          ? data.answerModeByInstance
          : {};
      const next = new Map<string, AutoYesInstanceSummary>();
      for (const [instanceId, raw] of Object.entries(instances)) {
        if (raw && typeof raw === 'object') {
          const s = raw as {
            enabled?: boolean;
            expiresAt?: number | null;
            blockedByContract?: boolean;
            notAnswering?: unknown;
            stopReason?: string;
          };
          const enabled = s.enabled ?? false;
          const answerMode = answerModes[instanceId];
          next.set(instanceId, {
            enabled,
            expiresAt: s.expiresAt ?? null,
            // Issue #3723
            ...(enabled && s.blockedByContract === true ? { blockedByContract: true } : {}),
            // Issue #3823
            ...(enabled && isAutoYesNotAnsweringReason(s.notAnswering) ? { notAnswering: s.notAnswering } : {}),
            // Issue #3863
            ...(enabled && isAutoYesAnswerMode(answerMode) ? { answerMode } : {}),
            // Issue #3730: a server older than the field sends none — plain OFF.
            ...(!enabled && s.stopReason === 'server-restart' ? { stopReason: 'server-restart' as const } : {}),
          });
        }
      }
      setAutoYesStateMap(next);
    } catch (err) {
      if (latestAutoYesRequestIdRef.current !== requestId) return;
      console.error('[WorktreeDetailRefactored] Error fetching auto-yes states:', err);
    }
  }, [worktreeId]);

  // Issue #874: Mobile now manages agent *instances* (折衷案). The shared roster
  // (agentInstances) lives in the DB; this hook owns ONLY the per-device "which
  // instances to show as tabs" selection (localStorage, never the DB) — so a
  // mobile user narrowing their tabs does not shrink the PC view (#837/#851).
  const {
    visibleInstances,
    visibleInstanceIds,
    toggleInstanceVisible,
    showInstances,
  } = useMobileSelectedInstances({ worktreeId, roster: agentInstances });

  // Mobile tabs are the per-device visible subset; PC uses the full roster.
  const displayedInstances = isMobile ? visibleInstances : agentInstances;

  // Derived CLI-tool list for surfaces that still take CLIToolType[] (TimerPane,
  // legacy props). Mobile = unique cliTools of the visible instances (instance
  // order); PC = the DB selection (unchanged).
  const mobileSelectedAgents = useMemo(
    () => Array.from(new Set(visibleInstances.map((inst) => inst.cliTool))),
    [visibleInstances],
  );

  // Issue #869/#874: keep activeInstanceId pointing at a currently-displayed
  // instance. PC uses the full roster; mobile uses the visible subset. When the
  // active instance disappears (rename/delete/reorder, or hidden on this
  // device), fall back to the first displayed instance. setActiveInstanceId
  // mirrors the instance's CLI tool into activeCliTab, so cliTool-keyed concerns
  // (auto-yes, status, kill, message/output fetch) follow the active instance on
  // both PC and mobile.
  // Issue #4013: waits for THIS worktree's roster (`rosterReady`). Before that
  // the roster is the default seed, so a saved non-first instance (claude-cc)
  // would look gone and the fallback would overwrite the saved value too.
  // Issue #4034: when the detail request keeps failing, the roster never lands
  // and the seed is what is displayed. A saved id that the seed does not show
  // then falls back to the seed's first — in state only (`setActiveInstanceIdRaw`),
  // so the saved value survives, and the roster's arrival puts it back.
  useEffect(() => {
    if (displayedInstances.length === 0) return;
    if (!rosterReady) {
      if (
        rosterFetchFailing &&
        !displayedInstances.some(inst => inst.id === activeInstanceId)
      ) {
        rosterFallbackActiveRef.current = true;
        setActiveInstanceIdRaw(displayedInstances[0].id);
      }
      return;
    }
    if (rosterFallbackActiveRef.current) {
      rosterFallbackActiveRef.current = false;
      let saved: string | null = null;
      try {
        saved = window.localStorage.getItem(ACTIVE_INSTANCE_STORAGE_KEY_PREFIX + worktreeId);
      } catch { /* localStorage unavailable */ }
      if (saved && displayedInstances.some(inst => inst.id === saved)) {
        setActiveInstanceId(saved);
        return;
      }
      // The saved id is not in the roster either: correct it as #4013 does,
      // saved value included (the fallback id is displayed, so the check
      // below would leave the stale one in storage).
      if (saved) {
        setActiveInstanceId(displayedInstances[0].id);
        return;
      }
    }
    if (!displayedInstances.some(inst => inst.id === activeInstanceId)) {
      setActiveInstanceId(displayedInstances[0].id);
    }
  }, [rosterReady, rosterFetchFailing, displayedInstances, activeInstanceId, setActiveInstanceId, worktreeId]);

  // Idempotent mirror: keep activeCliTab in sync with the active instance's CLI
  // tool even when activeInstanceId itself is unchanged (e.g. localStorage
  // restored an instance/cliTool pair that drifted). setActiveCliTab no-ops when
  // already equal.
  useEffect(() => {
    const inst = displayedInstances.find(i => i.id === activeInstanceId);
    if (inst && inst.cliTool !== activeCliTab) {
      // Issue #4034: during the roster-failure fallback the instance is a
      // stand-in, so its tool is shown without overwriting the saved tab.
      if (rosterFallbackActiveRef.current) setActiveCliTabRaw(inst.cliTool);
      else setActiveCliTab(inst.cliTool);
    }
  }, [displayedInstances, activeInstanceId, activeCliTab, setActiveCliTab]);

  // Issue #379 / #4703 (K13): disable auto-follow for full-screen TUI tools
  // (OpenCode V1/V2, Copilot). These render in alternate screen mode where menus
  // appear at the top; auto-following new content to bottom would hide them. The
  // per-tool answer is one table column, not a named comparison here.
  const disableAutoFollow = shouldDisableAutoFollow(activeCliTab);

  /**
   * Issue #869: Callback for AgentSettingsPane to update the agent instance
   * roster after a successful PATCH. The reconcile effect keeps activeInstanceId
   * valid if the active instance was renamed/removed.
   */
  const handleAgentInstancesChange = useCallback((instances: AgentInstance[]) => {
    // Issue #4145: a save for the previous worktree, answered after the switch.
    if (worktreeId !== worktreeIdRef.current) return;
    rosterSaveGenerationRef.current += 1;
    setAgentInstances(instances);
    // Issue #898: a roster edit applies to the active worktree, so keep the
    // roster tagged to it — reconcile must run against the edited roster (e.g.
    // a removed alias should be evicted from splits as before).
    setRosterWorktreeId(worktreeId);
  }, [worktreeId]);

  /** Issue #368: Callback for AgentSettingsPane to update vibeLocalModel */
  const handleVibeLocalModelChange = useCallback((model: string | null) => {
    // Issue #4145: a save for the previous worktree, answered after the switch.
    if (worktreeId !== worktreeIdRef.current) return;
    vibeLocalSaveGenerationRef.current += 1;
    setVibeLocalModel(model);
  }, [worktreeId]);

  /** Issue #374: Callback for AgentSettingsPane to update vibeLocalContextWindow */
  const handleVibeLocalContextWindowChange = useCallback((value: number | null) => {
    // Issue #4145: a save for the previous worktree, answered after the switch.
    if (worktreeId !== worktreeIdRef.current) return;
    vibeLocalSaveGenerationRef.current += 1;
    setVibeLocalContextWindow(value);
  }, [worktreeId]);

  /** Issue #4145: Info hands over the record its save returned (see fetchWorktree). */
  const handleWorktreeUpdate = useCallback((updated: Worktree) => {
    // A save for the previous worktree, answered after the switch: not this screen's
    // record, and no reason to throw away the read this screen is waiting for.
    if (updated.id !== worktreeIdRef.current) return;
    recordSaveGenerationRef.current += 1;
    setWorktree(updated);
  }, []);

  // Issue #4: Immediately refresh data when the polled agent changes (without
  // polling restart).
  //
  // Issue #3304: "the polled agent" is whoever `fetchMessages` and
  // `fetchCurrentOutput` ask about, which is not the tool tab alone. The phone
  // asks about the active INSTANCE (#874), so switching between two instances of
  // one tool changes it; PC's parent poll sends no `instance` and is answered
  // for the tool's primary (id === cliTool), so there only the tool does. The
  // key is built from the same three inputs the fetchers' stale guards compare,
  // which also covers a viewport that crosses the breakpoint while an alias
  // instance is active (the poll moves from the primary to the alias).
  const polledAgentKey = `${activeCliTab}::${isMobile ? activeInstanceId : activeCliTab}`;
  const prevPolledAgentKeyRef = useRef(polledAgentKey);
  useEffect(() => {
    if (prevPolledAgentKeyRef.current !== polledAgentKey) {
      prevPolledAgentKeyRef.current = polledAgentKey;
      // Clear stale data immediately for snappy UI.
      // Issue #736: terminal reset is owned by useTerminalPanePolling
      // (self-resets on the new cliToolId); only non-terminal state is cleared here.
      actions.clearMessages();
      actions.clearPrompt();
      // Issue #3821: the previous agent's decision is not about the next one's prompt.
      setPromptAutoYesDecision(undefined);
      // Issue #3304: all of the frame facts, as the pane hook does on the same
      // change — not the selection list alone. Left in place, the previous
      // agent's `ready` kept the mode button enabled over an agent nobody had
      // heard from yet, and `shift+tab` on a permission dialog allows every edit
      // (#2592).
      setPaneGate(CONTROLLER_PANE_GATE_NOTHING_ARRIVED);
      // Issue #5036: nor is the mark, or the time, the next agent's.
      resetScreenMark();
      // Fetch fresh data for the new agent. Each call takes the next request id,
      // so a response still in flight for the previous one is dropped (#597).
      void fetchMessages();
      void fetchCurrentOutput();
    }
  }, [polledAgentKey, actions, fetchMessages, fetchCurrentOutput, resetScreenMark]);

  // Issue #168: Re-fetch messages when showArchived toggle changes
  useEffect(() => {
    void fetchMessages();
  }, [showArchived, fetchMessages]);

  // Issue #701: Re-fetch messages when historyDisplayLimit changes
  useEffect(() => {
    void fetchMessages();
  }, [historyDisplayLimit, fetchMessages]);

  // Toast state for notifications (moved before event handlers that reference showToast)
  const { showToast } = useToast();

  // Issue #2656 / #4484: `?instance=<id>` from the sidebar's sessions view.
  //
  // The URL's id becomes a pending request tied to THIS worktree and a token.
  // It is not consumed until it is applied or ended:
  // - it waits for this worktree's roster (`rosterReady`; before that the
  //   roster is the default seed and an alias like `claude-2` looks unknown),
  //   and for X itself to be in it: a roster without X (a stand-in roster, a
  //   save not seen yet) is looked at again on every roster change;
  // - X in the roster: on the phone it is made visible first (or the reconcile
  //   effect would switch it back) and becomes the active instance, which is
  //   what the phone shows and sends to — done. On the PC it becomes the active
  //   instance and `instanceSelectionRequest` is handed to the PC layout, which
  //   routes it through the split container's placement path (#3514) and
  //   acknowledges it only once the committed selected split shows X
  //   (`acknowledgeInstanceSelection(token, 'applied')`), or with `'refused'`.
  //   Until then a rebuild of the PC layout hands it over again;
  // - it ends without a word when the user leaves the worktree, opens another
  //   URL, or picks an instance by hand (`cancelInstanceSelectionRequest`), so
  //   an old request never overrides what the user chose later;
  // - it ends with a toast after INSTANCE_QUERY_GRACE_MS of not being applied —
  //   whatever the reason (never in the roster, left it again, no PC layout to
  //   apply it) — naming the instance the screen shows and sends to instead.
  // The parameter itself is removed with `router.replace` once the roster is
  // ready (same path, other query parameters kept, no scroll); the request
  // lives on in state. `handledInstanceParamRef` makes one URL apply once even
  // though the effect re-runs until the replaced URL arrives; it is cleared
  // when the parameter disappears, so clicking the same row again applies again.
  // Sends made before the request is applied go where the To: line says (the
  // selected split's instance), as any send does (PM decision on #4484).
  const [pendingInstanceQuery, setPendingInstanceQuery] =
    useState<PendingInstanceQuery | null>(null);
  const pendingInstanceQueryRef = useRef(pendingInstanceQuery);
  pendingInstanceQueryRef.current = pendingInstanceQuery;
  const instanceSelectionTokenRef = useRef(0);
  const handledInstanceParamRef = useRef<string | null>(null);
  const replacedInstanceParamRef = useRef<string | null>(null);
  const rosterReadyRef = useRef(rosterReady);
  rosterReadyRef.current = rosterReady;

  const instanceLabelOf = useCallback(
    (instanceId: string): string => {
      const inst = agentInstancesRef.current.find((i) => i.id === instanceId);
      return inst ? getInstanceLabel(inst) : instanceId;
    },
    [],
  );

  // Take the URL's id as a new request (it replaces an older one).
  useEffect(() => {
    if (requestedInstanceId === null) {
      handledInstanceParamRef.current = null;
      replacedInstanceParamRef.current = null;
      return;
    }
    const paramKey = `${worktreeId}\n${requestedInstanceId}`;
    if (handledInstanceParamRef.current === paramKey) return;
    handledInstanceParamRef.current = paramKey;
    instanceSelectionTokenRef.current += 1;
    setPendingInstanceQuery({
      worktreeId,
      instanceId: requestedInstanceId,
      token: instanceSelectionTokenRef.current,
      startedAt: Date.now(),
      activated: false,
      previousActiveId: null,
    });
  }, [requestedInstanceId, worktreeId]);

  // Remove the parameter once this worktree's roster is ready.
  useEffect(() => {
    if (requestedInstanceId === null || !rosterReady) return;
    const paramKey = `${worktreeId}\n${requestedInstanceId}`;
    if (handledInstanceParamRef.current !== paramKey) return;
    if (replacedInstanceParamRef.current === paramKey) return;
    replacedInstanceParamRef.current = paramKey;
    const params = new URLSearchParams(searchParams?.toString() ?? '');
    params.delete(SESSION_INSTANCE_QUERY_PARAM);
    const query = params.toString();
    const basePath = pathname ?? `/worktrees/${worktreeId}`;
    router.replace(query ? `${basePath}?${query}` : basePath, { scroll: false });
  }, [requestedInstanceId, rosterReady, searchParams, pathname, worktreeId, router]);

  // Apply it once X is in this worktree's roster.
  const pendingInstanceInRoster =
    pendingInstanceQuery !== null &&
    agentInstances.some((inst) => inst.id === pendingInstanceQuery.instanceId);
  useEffect(() => {
    const pending = pendingInstanceQuery;
    if (!pending) return;
    if (pending.worktreeId !== worktreeId) {
      // Left the worktree it was asked for: end it, silently.
      setPendingInstanceQuery((cur) => (cur?.token === pending.token ? null : cur));
      return;
    }
    if (!rosterReady || !pendingInstanceInRoster) return;
    if (isMobile) {
      // The phone shows `activeInstanceId` directly; no PC request is left behind.
      showInstances([pending.instanceId]);
      setActiveInstanceId(pending.instanceId);
      setPendingInstanceQuery((cur) => (cur?.token === pending.token ? null : cur));
      return;
    }
    if (pending.activated) return;
    const previousActiveId = activeInstanceIdRef.current;
    setActiveInstanceId(pending.instanceId);
    setPendingInstanceQuery((cur) =>
      cur?.token === pending.token ? { ...cur, activated: true, previousActiveId } : cur,
    );
  }, [
    pendingInstanceQuery,
    pendingInstanceInRoster,
    worktreeId,
    rosterReady,
    isMobile,
    showInstances,
    setActiveInstanceId,
  ]);

  // The grace covers the whole unapplied state, not only the first roster.
  const pendingToken = pendingInstanceQuery?.token ?? null;
  const pendingStartedAt = pendingInstanceQuery?.startedAt ?? null;
  useEffect(() => {
    if (pendingToken === null || pendingStartedAt === null) return;
    const remaining = Math.max(0, pendingStartedAt + INSTANCE_QUERY_GRACE_MS - Date.now());
    const timer = setTimeout(() => {
      const pending = pendingInstanceQueryRef.current;
      if (!pending || pending.token !== pendingToken) return;
      setPendingInstanceQuery(null);
      if (pending.worktreeId !== worktreeIdRef.current) return;
      const inRoster =
        rosterReadyRef.current &&
        agentInstancesRef.current.some((inst) => inst.id === pending.instanceId);
      if (!inRoster) {
        showToast(
          tWorktree('detail.instanceQueryNotInRoster', {
            instance: pending.instanceId,
            current: instanceLabelOf(activeInstanceIdRef.current),
          }),
          'warning',
        );
        return;
      }
      // In the roster but never applied (no PC layout took it): do not leave the
      // header on X while the split still sends elsewhere.
      let current = activeInstanceIdRef.current;
      if (
        pending.activated &&
        pending.previousActiveId !== null &&
        current === pending.instanceId &&
        agentInstancesRef.current.some((inst) => inst.id === pending.previousActiveId)
      ) {
        current = pending.previousActiveId;
        setActiveInstanceId(current);
      }
      showToast(
        tWorktree('detail.instanceQueryNotApplied', {
          instance: pending.instanceId,
          current: instanceLabelOf(current),
        }),
        'warning',
      );
    }, remaining);
    return () => clearTimeout(timer);
  }, [pendingToken, pendingStartedAt, showToast, tWorktree, instanceLabelOf, setActiveInstanceId]);

  // What the PC layout is handed: only while X is in this worktree's roster.
  const pendingInstanceId = pendingInstanceQuery?.instanceId ?? null;
  const pendingWorktreeId = pendingInstanceQuery?.worktreeId ?? null;
  const instanceSelectionRequest = useMemo<{ instanceId: string; token: number } | null>(
    () =>
      pendingToken !== null &&
      pendingInstanceId !== null &&
      pendingWorktreeId === worktreeId &&
      !isMobile &&
      rosterReady &&
      pendingInstanceInRoster
        ? { instanceId: pendingInstanceId, token: pendingToken }
        : null,
    [pendingToken, pendingInstanceId, pendingWorktreeId, worktreeId, isMobile, rosterReady, pendingInstanceInRoster],
  );

  // Issue #2656 / #4484: the PC layout calls this once the request is applied
  // (the committed selected split shows X) or refused. Only the matching token
  // clears it, so a newer request is never dropped. On `refused`, the screen
  // says so and names the instance the selected split still shows.
  const acknowledgeInstanceSelection = useCallback(
    (token: number, outcome: 'applied' | 'refused' = 'applied', currentInstanceId?: string) => {
      const pending = pendingInstanceQueryRef.current;
      if (pending === null || pending.token !== token) return;
      pendingInstanceQueryRef.current = null;
      setPendingInstanceQuery((cur) => (cur?.token === token ? null : cur));
      if (outcome === 'refused') {
        showToast(
          tWorktree('detail.instanceQueryNotApplied', {
            instance: pending.instanceId,
            current: instanceLabelOf(currentInstanceId ?? activeInstanceIdRef.current),
          }),
          'warning',
        );
      }
    },
    [showToast, tWorktree, instanceLabelOf],
  );

  // Issue #4484: a manual pick (header, a split, a phone tab) ends a request
  // still waiting, silently, so it cannot override the pick later.
  const cancelInstanceSelectionRequest = useCallback(() => {
    if (pendingInstanceQueryRef.current === null) return;
    pendingInstanceQueryRef.current = null;
    setPendingInstanceQuery(null);
  }, []);

  // ========================================================================
  // Event Handlers
  // ========================================================================

  /**
   * Show Toast notification when tab limit is reached.
   * [DR1-010, DR2-003] Dynamic message using MAX_FILE_TABS constant.
   */
  const showTabLimitToast = useCallback(() => {
    showToast(`Maximum ${MAX_FILE_TABS} file tabs. Close a tab first.`, 'info');
  }, [showToast]);

  /** Handle file path click in history pane */
  const handleFilePathClick = useCallback((path: string) => {
    if (isMobile) {
      setMobileFileViewerPath(path);
    } else {
      const result = tabsActions.openFile(path);
      if (result === 'limit_reached') {
        showTabLimitToast();
      }
    }
  }, [isMobile, tabsActions, showTabLimitToast]);

  /**
   * Handle file select from FileTreeView
   * Opens the file tab panel (desktop) or the FileViewer modal (mobile) for every file, .md included
   * Issue #438: Uses file tabs instead of modal for non-editable files on desktop
   */
  const handleFileSelect = useCallback((path: string) => {
    if (isMobile) {
      // Mobile: all files open in FileViewer modal (includes MARP, path copy, fullscreen)
      setMobileFileViewerPath(path);
    } else {
      // Desktop: open in file tab panel (including .md files for preview)
      const result = tabsActions.openFile(path);
      if (result === 'limit_reached') {
        showTabLimitToast();
      }
    }
  }, [isMobile, tabsActions, showTabLimitToast]);

  /**
   * Handle opening a file from a link in MarkdownPreview/HtmlPreview (Issue #505).
   * Opens the file as a new tab, or shows Toast if limit is reached.
   */
  const handleOpenFile = useCallback((path: string) => {
    const result = tabsActions.openFile(path);
    if (result === 'limit_reached') {
      showTabLimitToast();
    }
  }, [tabsActions, showTabLimitToast]);

  /** Handle closing mobile FileViewer modal */
  const handleMobileFileViewerClose = useCallback(() => {
    setMobileFileViewerPath(null);
  }, []);

  /** Handle file save in tab panel - refresh tree to reflect changes (savedPath accepted for callback interface compatibility) */
  const handleFilePanelSave = useCallback((_savedPath: string) => {
    setFileTreeRefresh(prev => prev + 1);
  }, []);

  /**
   * [Issue #1108] Controller-owned part of the Files full view reset. The
   * FileTreeView toolbar button resets its own view state (expansion / cache /
   * scroll) and then calls this to clear search and close open file surfaces:
   * desktop tabs plus the mobile file viewer (mobile has no tabs).
   */
  const resetFileTreeView = useCallback(() => {
    fileSearch.clearSearch();
    tabsActions.closeAllTabs();
    setMobileFileViewerPath(null);
  }, [fileSearch, tabsActions]);

  /** Handle file save in editor - refresh tree to reflect changes (savedPath accepted for callback interface compatibility) */
  const handleEditorSave = handleFilePanelSave;

  /** Handle ActivityBar toggle (PC) */
  const handleActivityToggle = useCallback(
    (id: ActivityId) => {
      toggleActivity(id);
    },
    [toggleActivity]
  );

  /**
   * Open a specific activity without the toggle-closed behaviour (Issue #1816).
   *
   * The header's verification chip means "show me this", so re-clicking it
   * while the pane is already open must not close the thing it points at —
   * which `toggleActivity` would do.
   */
  const handleActivityOpen = useCallback(
    (id: ActivityId) => {
      setActiveActivity(id);
    },
    [setActiveActivity]
  );

  /** Handle info button click - open info modal */
  const handleInfoClick = useCallback(() => {
    setIsInfoModalOpen(true);
  }, []);

  /** Handle info modal close */
  const handleInfoModalClose = useCallback(() => {
    setIsInfoModalOpen(false);
  }, []);

  /** Handle prompt response submission */
  const handlePromptRespond = useCallback(
    async (answer: string): Promise<void> => {
      // Issue #4345 1c 再指示 2 (K1): the press's token — the gate reads its registration.
      const operation = beginHandoffPageOperation(handoffRegistrationRef);
      actions.setPromptAnswering(true);
      let outcome: PromptResponseOutcome;
      // Issue #4031: a failure stopped part-way (keys may be on the pane).
      let partial = false;
      try {
        // Issue #287: Use shared builder to include promptType and defaultOptionNumber
        // so the API can use cursor-key navigation even when promptCheck re-verification fails.
        // Issue #874: on mobile target the active agent instance (the builder only
        // attaches instanceId when non-primary, so PC stays byte-identical).
        // Issue #1738: `prompt.data` may be the degraded structured form (#1725),
        // and `promptType` on this body is a PromptType — a union the
        // unclassified sentinel is deliberately not a member of. Passing null
        // for it sends no promptType at all, which is the truthful answer to
        // "what kind of prompt is this?" when nobody could read the dialog.
        // Unreachable from the UI today: neither surface draws a control for the
        // degraded form, so nothing can call this with one.
        const requestBody = buildPromptResponseBody(
          answer,
          activeCliTab,
          // #3184: type narrowing only — the builder takes the closed `PromptData`
          // union (#1725); nothing about what is shown is decided here.
          isAnswerablePromptData(state.prompt.data) ? state.prompt.data : null,
          isMobileRef.current ? activeInstanceIdRef.current : undefined,
        );

        // Issue #4345 1c: the answer's 401 reaches the gateway before the reply is read.
        const response = await fetchForHandoffPage(
          handoffRegistrationRef,
          `/api/worktrees/${worktreeId}/prompt-response`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Issue #4684 PR2: a new key for each press (each call); the network's own resend of this
            // request carries the same body, so the same key, and the server answers it with this one's.
            body: JSON.stringify({ ...requestBody, operationKey: newSendOperationKey() }),
          },
          handoffPageOperationOptions(operation),
        );
        ({ outcome, partial } = await readPromptResponseReply(response));
      } catch (err) {
        // Issue #4345 1c 再指示 2 (K1): not sent (the page's gate refused it) — nothing happened: no
        // toast, the card stays as it was.
        if (isHandoffPageOperationRefused(err)) {
          actions.setPromptAnswering(false);
          return;
        }
        // The request got no reply at all. Issue #4714 item 4: it may have arrived (cut before the
        // headers) — read as part-way, so the user looks before answering again.
        console.error('[WorktreeDetailRefactored] Error sending prompt response:', err);
        ({ outcome, partial } = noReplyPromptResponse());
      }
      try {
        // Issue #2468 / #3292: only `answered` clears the card. A refusal (a
        // 200 `{ success: false, reason }`), a reply that is not 2xx and no
        // reply at all leave it up and tell the user — the same contract as
        // the split pane's `handlePromptRespond`.
        if (outcome === 'answered') {
          actions.clearPrompt();
        } else {
          const notice = promptResponseNotice(outcome, partial);
          showToast(tWorktree(notice.messageKey), notice.type);
        }
        // Immediately fetch current output to update terminal without waiting for polling
        await fetchCurrentOutput();
      } finally {
        actions.setPromptAnswering(false);
      }
    },
    [worktreeId, actions, fetchCurrentOutput, activeCliTab, state.prompt.data, showToast, tWorktree]
  );

  /** Handle prompt dismiss without response */
  const handlePromptDismiss = useCallback(() => {
    actions.clearPrompt();
  }, [actions]);

  /** Handle mobile tab navigation */
  const handleMobileTabChange = useCallback(
    (tab: MobileTab) => {
      actions.setMobileActivePane(tab);
    },
    [actions]
  );

  /** Handle message sent - refresh messages after sending */
  const handleMessageSent = useCallback(
    () => {
      // Refresh messages after sending
      void fetchMessages();
      void fetchCurrentOutput();
    },
    [fetchMessages, fetchCurrentOutput]
  );

  /**
   * Handle auto-yes toggle (Issue #225: duration, Issue #314: stopPattern).
   *
   * Issue #740: parameterized by cliToolId via a curried factory so each PC
   * split footer can toggle auto-yes for its OWN CLI independently. The factory
   * is stable per worktreeId (cliToolId is captured per call), keeping split
   * re-renders down. `activeInstanceIdRef` is read inside so the stop-reason ref
   * is only updated for the active instance (preserving existing toast detection).
   *
   * Issue #896: also parameterized by instanceId so each instance toggles its
   * OWN auto-yes (a 3-part poller key for aliases). instanceId defaults to the
   * primary (=== cliToolId) when omitted.
   */
  const makeAutoYesToggleHandler = useCallback(
    (cliToolId: CLIToolType, instanceId?: string) =>
      async (params: AutoYesToggleParams): Promise<void> => {
        const effectiveInstanceId = instanceId ?? cliToolId;
        try {
          // Issue #4345 1c: the toggle's 401 reaches the gateway before the failure is told.
          const response = await fetchForHandoffPage(handoffRegistrationRef, `/api/worktrees/${worktreeId}/auto-yes`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              enabled: params.enabled,
              cliToolId,
              instanceId: effectiveInstanceId,
              duration: params.duration,
              stopPattern: params.stopPattern,
              // Issue #3863: the mode chosen in the dialog, the default named
              // explicitly — so turning it on from a screen that read OFF while
              // another tab had it on in `careful` still means what was chosen.
              ...(params.enabled ? { answerMode: params.answerMode ?? DEFAULT_AUTO_YES_ANSWER_MODE } : {}),
            }),
          });
          if (response.ok) {
            const data = await response.json();
            // Issue #4145: toggled on the previous worktree, answered after the switch.
            // This map is the new worktree's, keyed by the same instance ids.
            if (worktreeId !== worktreeIdRef.current) return;
            // Issue #3723: a whole-worktree GET that started before this POST
            // answered read the state from before the toggle (e.g. an alias's
            // expired arming); landing after this write it would turn the toggle
            // back OFF and stop the contract re-read. Advancing the same counter
            // the GETs check retires every GET already in flight — one started
            // after this point is newer than the toggle and is adopted.
            ++latestAutoYesRequestIdRef.current;
            // Issue #4145: the same for a current-output poll, which writes the
            // same map. The next poll brings what the retired answer also carried.
            ++latestCurrentOutputRequestIdRef.current;
            // Issue #5036: its 503 is retired with it.
            writeOffScreenAsks();
            // Issue #525/#896: Store per-instance state keyed by the toggled instance.
            setAutoYesStateMap(prev => {
              const next = new Map(prev);
              // Issue #3723: the arming response names the contract policy.
              const blocked = data.enabled === true && data.contractPolicy?.mode === 'off';
              // Issue #3823: and why it answers nothing, when it does not.
              const notAnswering = data.enabled === true && isAutoYesNotAnsweringReason(data.notAnswering)
                ? data.notAnswering
                : undefined;
              // Issue #3863: the mode the server armed with (an older server names none).
              const answerMode = data.enabled === true && isAutoYesAnswerMode(data.answerMode)
                ? data.answerMode
                : undefined;
              next.set(effectiveInstanceId, {
                enabled: data.enabled,
                expiresAt: data.expiresAt,
                ...(blocked ? { blockedByContract: true } : {}),
                ...(notAnswering ? { notAnswering } : {}),
                ...(answerMode ? { answerMode } : {}),
              });
              return next;
            });
            // Issue #740/#896: the stop-reason ref tracks the ACTIVE instance only;
            // avoid clobbering it when a non-active split is toggled.
            if (effectiveInstanceId === activeInstanceIdRef.current) {
              prevAutoYesEnabledRef.current = data.enabled;
            }
            // Issue #3723: the GETs retired above may have been the only reader
            // of the OTHER instances (the current-output poll seeds one). Re-read
            // the whole map now, newer than this toggle, so an alias armed all
            // along is not left reading OFF — and the contract re-read's
            // "anything armed?" gate is decided by this answer, not by the
            // single entry this POST wrote.
            void fetchAutoYesStates();
          } else if (params.enabled) {
            // Issue #4436: a tool-policy refusal of the enabling (409 TOOL_POLICY_DENIED)
            // changed nothing on the server; the toggle shows its reason and links.
            const refused = parseToolPolicyRefusal(response.status, await response.json().catch(() => null));
            if (refused) throw new ToolPolicyRefusalError(refused);
          }
        } catch (err) {
          if (err instanceof ToolPolicyRefusalError) throw err;
          console.error('[WorktreeDetailRefactored] Error toggling auto-yes:', err);
        }
      },
    [worktreeId, fetchAutoYesStates, writeOffScreenAsks],
  );

  /**
   * Mobile + active-instance default handler (unchanged behavior). Issue #740:
   * thin wrapper over the curried factory bound to the current active instance
   * so the Mobile AutoYesToggle call site stays untouched. Issue #896: binds the
   * active instance id so mobile toggles the active instance's auto-yes.
   */
  const handleAutoYesToggle = useCallback(
    (params: AutoYesToggleParams): Promise<void> =>
      makeAutoYesToggleHandler(activeCliTab, activeInstanceId)(params),
    [makeAutoYesToggleHandler, activeCliTab, activeInstanceId],
  );

  /**
   * Issue #1171: kill-session confirmation is driven by a target *snapshot*
   * value, not a separate boolean. `killTarget !== null` opens the dialog; the
   * captured (cliToolId, instanceId, label) is the sole source of truth for what
   * gets terminated — never re-derived from active/focus state at confirm time.
   */
  const [killTarget, setKillTarget] = useState<SessionKillTarget | null>(null);
  // Issue #4145: the target names an instance, not a worktree, and instance ids repeat
  // across worktrees: confirming after a switch would end the new worktree's session.
  useEffect(() => {
    setKillTarget(null);
  }, [worktreeId]);
  /**
   * Issue #1171: in-flight POST guard. Disables the Confirm button (prevents a
   * double-submit) and makes Cancel/close a no-op so the target is preserved
   * until the request settles. A ref mirror backs the SYNCHRONOUS guard: React
   * state is stale within a rapid double-click's shared closure, so the ref is
   * the authoritative "already submitting" check while `isKillPending` drives UI.
   */
  const [isKillPending, setIsKillPending] = useState(false);
  const isKillPendingRef = useRef(false);

  /**
   * Issue #1171: open the confirm dialog for an explicit target snapshot. Used
   * by each PC terminal split's End button, which builds its OWN target from its
   * own instance so a non-focused split terminates exactly the session it shows.
   */
  const openKillConfirm = useCallback((target: SessionKillTarget): void => {
    setKillTarget(target);
  }, []);

  /**
   * Issue #1171: open the confirm dialog for the CURRENT active agent instance.
   * Used by the DesktopHeader / Mobile End buttons (whose target is the active
   * instance). The target is snapshotted here at press time via refs.
   */
  const openActiveKillConfirm = useCallback((): void => {
    const instanceId = activeInstanceIdRef.current;
    const cliToolId = activeCliTabRef.current;
    const label = getActiveInstanceLabel(agentInstancesRef.current, instanceId, cliToolId);
    setKillTarget({ cliToolId, instanceId, label });
  }, []);

  /**
   * Issue #1171: execute the kill for the snapshotted target only. Issue #4227: the body is
   * the existing stop as it was, taken out as `stopSession(target)` so the hand-off's stop
   * button (G-4) runs the same one — not a copy — for the target it snapshotted. pr2e (codex
   * P2-2): it says how it ended, so the hand-off's plain stop says "stopped" only when it did.
   */
  const stopSession = useCallback(async (target: SessionKillTarget | null, operation?: HandoffPageOperation): Promise<SessionStopResult> => {
    if (!target || isKillPendingRef.current) return 'unknown';
    isKillPendingRef.current = true;
    setIsKillPending(true);
    // Issue #4345 1b: the kill's owner and order, fixed as it leaves (this page's registration then).
    // 再指示 2 (K1): an operation of the page (gated before it is sent: the registration held now, or
    // — from the hand-off's stop — the stop's token, whose record capability the kill's leaving makes).
    const killAuthRequest = beginHandoffPageRequest(operation ? operation.registration : handoffRegistrationRef.current, {
      kind: 'operation',
      inside: true,
      operation: operation ?? null,
    });

    // Issue #1171: only wipe the GLOBAL (mobile-consumed / active-scoped) message
    // + prompt state when the killed target IS the active instance. A PC split
    // ending a non-active instance must not clear the active view's state.
    const syncActiveGlobalState = () => {
      if (target.instanceId === activeInstanceIdRef.current) {
        // Issue #4145: an answer in flight read the session being ended; landing
        // after this it would put back what is cleared here.
        ++latestMessagesRequestIdRef.current;
        ++latestCurrentOutputRequestIdRef.current;
        // Issue #5036: nor does its 503 mark anything.
        writeOffScreenAsks();
        actions.clearMessages();
        // Issue #736: terminal reset is reflected per-split by
        // useTerminalPanePolling; only non-terminal global state is cleared here.
        actions.clearPrompt();
      }
    };

    // Issue #4145: the switch has already closed this kill's dialog, and what is on
    // screen now is another worktree's, under the same instance ids: its prompt, its
    // read and any dialog opened since are left alone.
    const isStillOnScreen = (): boolean => worktreeId === worktreeIdRef.current;
    const finishEnded = async (): Promise<void> => {
      if (!isStillOnScreen()) return;
      syncActiveGlobalState();
      await fetchWorktree();
      if (isStillOnScreen()) setKillTarget(null);
    };

    try {
      // Issue #874/#875: always scope the kill to the target agent instance. The
      // primary instance uses instanceId === cliToolId (byte-identical session
      // name); alias instances terminate only that instance's session.
      // Issue #4345 1b: its 401 reaches the registry before it becomes a "refused" (the toast and
      // the kept target as before); what the kill did is still recorded for its own target.
      await killSessionThroughGateway(worktreeId, target, killAuthRequest);
      await finishEnded();
      return 'stopped';
    } catch (err) {
      // Issue #4345 1c 再指示 2 (K1): not sent (the page's gate refused it) — not a kill's result:
      // no toast, nothing recorded, the target kept. Told apart before it is classified.
      if (isHandoffPageOperationRefused(err)) return 'not-sent';
      // Issue #1171: a 404 means the session already ended (natural-termination
      // race). The goal is achieved, so re-sync and close rather than error.
      const failure = classifyKillFailure(err);
      if (failure === 'ended') {
        await finishEnded();
        return 'stopped';
      } else if (failure === 'refused') {
        // Keep the target so the user can retry; surface a failure toast.
        showToast(tWorktree('session.failedToKill'), 'error');
        return 'refused';
      } else {
        // Issue #4160: this answer says nothing about the session, so what is running
        // now decides. Another worktree is on screen after a switch and this one's
        // dialog is gone: not worth a read, and the toast names the session.
        // Issue #4345 1c 再指示 1: the page's read (its 401 reaches the gateway; the kill's record goes on).
        const running = isStillOnScreen() ? await readRunningInstancesForPage(handoffRegistrationRef, worktreeId) : null;
        if (running === null) {
          showToast(tCommon('sessionKill.outcomeUnknown', { label: target.label }), 'warning');
          return 'unknown';
        } else if (running[target.instanceId] !== true) {
          await finishEnded();
          return 'stopped';
        } else if (failure === 'errored') {
          showToast(tWorktree('session.failedToKill'), 'error');
          return 'failed';
        } else {
          // Issue #4160: past the deadline the kill may still be working (a tool's
          // graceful exit takes seconds), so this is not called a failure. Pressing
          // again is safe: a session that has gone by then answers 404.
          showToast(tCommon('sessionKill.inProgress', { label: target.label }), 'warning');
          return 'unknown';
        }
      }
    } finally {
      isKillPendingRef.current = false;
      setIsKillPending(false);
    }
  }, [worktreeId, actions, fetchWorktree, showToast, tWorktree, tCommon, writeOffScreenAsks]);

  const handleKillConfirm = useCallback(async (): Promise<void> => {
    await stopSession(killTarget);
  }, [killTarget, stopSession]);

  /**
   * Issue #4227 (G-4, design `mem-ui-4227.md` §4.1): "end" on a branch set to be attended
   * (`popup`) with mode `on` opens the hand-off dialog for the snapshotted target instead
   * of the plain confirmation; anything else (unattended, mode not `on`, or the mode not
   * readable) opens the plain confirmation as before. The hand-off never kills: its stop
   * button runs {@link stopForHandoff}, the existing stop, from its handler only.
   */
  /**
   * G10 (G-PR4, the UAT of G-PR3 (差し戻し 4)): a page made anew (Next keys it by `[id]`, AppShell
   * draws it under another parent for PC and phone) starts from the opening it would take back
   * ({@link handoffTakeBackOf}, the effect's own condition) instead of from nothing, so the dialog
   * is drawn by the first render rather than after the effect. Read once per mount (React's
   * StrictMode may run it twice: it reads only — nothing begins, closes or patches in render).
   */
  const [initialHandoff] = useState(() => handoffTakeBackOf(worktreeId, isCliToolType));
  const [handoffTarget, setHandoffTarget] = useState<SessionKillTarget | null>(initialHandoff?.target ?? null);
  /** Mirrors `handoffTarget` for the paths below, read in the same tick. */
  const handoffTargetRef = useRef<SessionKillTarget | null>(initialHandoff?.target ?? null);
  /** pr2f: the opening {@link openHandoff} began; the page's closes name it (never a newer one). */
  const handoffOpeningRef = useRef<HandoffOpeningToken | null>(initialHandoff?.token ?? null);
  /**
   * Issue #4227 pr2d (design §4.1.1): the page's only way of closing the hand-off. It asks the
   * one rule (`closeHandoffOpening`, which asks `askHandoffClose`) with the path's name: while the
   * dialog stops, sends or holds an unknown decide, or waits for its cancel's answer, it stays
   * (and says why). The rule reads the store of `@/lib/handoff/close-rule` (pr2e), so a dialog
   * not drawn at the moment (the page's Loading) holds as much as one drawn. The guard
   * `handoff-close-paths-4227` keeps `setHandoffTarget(null)` here only. pr2f: it names the
   * opening it began; `stale` (another opening began since, e.g. another page's) means its own is
   * over already — its target goes, and the other opening is not touched (its units stay in the store).
   */
  const closeHandoffBy = useCallback((path: HandoffClosePath): boolean => {
    if (handoffTargetRef.current === null) return true;
    const opening = handoffOpeningRef.current;
    const answer = opening === null ? null : closeHandoffOpening(opening, path);
    if (answer !== null && answer !== 'stale') return false;
    handoffOpeningRef.current = null;
    handoffTargetRef.current = null;
    setHandoffTarget(null);
    return true;
  }, []);
  const openHandoff = useCallback((target: SessionKillTarget, resumed: HandoffOpeningToken | null = null): void => {
    // pr2e: a new opening in the store (the request is made by the dialog for it); the units of
    // the worktree are not touched. G10: `resumed` is the store's live opening taken back by a
    // page made again (no new opening: the dialog finds it and makes nothing again).
    handoffOpeningRef.current = resumed ?? beginHandoffOpening(worktreeId, target).token;
    handoffTargetRef.current = target;
    setHandoffTarget(target);
  }, [worktreeId]);
  /**
   * pr3c (review B P2-1): the worktree the effect below last ran for. A new mount starts at null,
   * so only a change of `worktreeId` on a mounted page is a switch — not the page made again, nor
   * React's StrictMode running a new mount's effects twice (dev, the e2e's `npm run dev`).
   */
  const handoffEffectWorktreeRef = useRef<string | null>(null);
  useEffect(() => {
    // G10 (design §4.1.1, the UAT of G-PR1+G-PR2): the page itself is made again when the layout
    // switches (AppShell draws its children under another parent for PC and phone) and when the
    // worktree changes (Next keys the page by its `[id]`), so this hook mounts anew with no target
    // while the store keeps the opening. Taken back here, the dialog is drawn open again without a
    // person's press: this worktree's live opening (with or without a unit), and another
    // worktree's while it holds a decide being sent or unknown (the invariant's units: they wait
    // for the person's choice) — asked as a switch below, the rule keeps it (foreign). Another
    // worktree's stop or cancel ends by its own answer and is not taken back (its page may begin
    // its own opening meanwhile, pr2f).
    const switched = handoffEffectWorktreeRef.current !== null && handoffEffectWorktreeRef.current !== worktreeId;
    handoffEffectWorktreeRef.current = worktreeId;
    const live = handoffStoreSnapshot().opening;
    // pr3c: this worktree's live opening, already taken back by this page (StrictMode's second
    // run, or back on the opening's own worktree; G10: or by the first render's initial state):
    // nothing to do — never closed by the rerun.
    if (live !== null && !live.closed && live.worktreeId === worktreeId && handoffTargetRef.current !== null && handoffOpeningRef.current === live.token) return;
    const back = handoffTakeBackOf(worktreeId, isCliToolType);
    if (handoffTargetRef.current === null && back !== null) {
      if (!closeHandoffBy('page-end')) return;
      openHandoff(back.target, back.token);
      if (back.worktreeId === worktreeId) return;
    }
    // pr2d: a switch of worktree asks the rule too. Kept, the dialog shows that it is another
    // worktree's and runs nothing of it here but the unit's drop and closing. pr3c: asked only
    // when the worktree did change on this page (a page made again starts with no target).
    if (switched) closeHandoffBy('worktree-switch');
  }, [worktreeId, closeHandoffBy, openHandoff]);
  /**
   * The hand-off's "end" for an explicit target snapshot: the PC split's own End (and its
   * restart), like {@link openKillConfirm}. The mode is read once per press; a read that
   * fails, answers anything but `on` + `popup`, or takes longer than
   * {@link END_MODE_READ_TIMEOUT_MS} opens the plain confirmation, so "end" never hangs on it.
   * Issue #4345 1a: but for a 401 the registry takes (the session expired): that opens nothing.
   */
  /**
   * Issue #4227 pr2c (review B P3-5): one read at a time. A press while the mode is being read
   * is ignored, so two answers that differ (one past its deadline, one `on`) cannot open both
   * the plain confirmation and the hand-off; and whichever opens closes the other.
   */
  const endReadingRef = useRef<object | null>(null);
  useEffect(() => {
    // Another worktree's read answers nothing here (`startedFor` below): it holds no press.
    endReadingRef.current = null;
  }, [worktreeId]);
  const openEnd = useCallback(async (target: SessionKillTarget): Promise<void> => {
    if (endReadingRef.current !== null) return;
    // Issue #4317 PR1: the press belongs to this page's registration; a page not registered (yet,
    // or any more) or not the current one, or the session expired (再指示 2), opens nothing.
    const registration = handoffRegistrationRef.current;
    if (!handoffPageMayStart(registration)) return;
    // pr2d (PM Claude pr2c P3-2): a hand-off that holds something is not replaced by another
    // "end" (asked again after the read, which may take seconds).
    if (handoffTargetRef.current !== null && askHandoffClose('page-end') !== null) return;
    const reading = {};
    endReadingRef.current = reading;
    // Issue #4345 1a: the read's owner and order, fixed at the press.
    const authRequest = beginHandoffPageRequest(registration);
    const startedFor = worktreeId;
    let attended = false;
    // Issue #4345 1a 再指示 1: this press's own 401 was taken — kept for the press, so a recovery
    // (a newer detail read's success) while the body is read does not reopen the plain confirmation.
    let expiredTaken = false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), END_MODE_READ_TIMEOUT_MS);
    try {
      const response = await fetch(`/api/worktrees/${encodeURIComponent(worktreeId)}/mem/mode`, { signal: controller.signal });
      // Issue #4345 1a: reported before the body is read. A 401 taken expires the session, and this
      // press then opens nothing — not the plain confirmation either (intended), even if the session
      // recovers before the press ends (再指示 1). A 401 not
      // taken (older than an answer taken, another registration's), a 5xx, a 403, a timeout or no
      // response fall back to the plain confirmation as before.
      expiredTaken = reportHandoffPageResponse(authRequest, response);
      const body = (await response.json()) as { ok?: boolean; mode?: string; features?: { popup?: boolean } };
      attended = response.ok && body.ok === true && body.mode === 'on' && body.features?.popup === true;
    } catch {
      attended = false;
    } finally {
      clearTimeout(timer);
      if (endReadingRef.current === reading) endReadingRef.current = null;
    }
    if (expiredTaken) return;
    if (startedFor !== worktreeIdRef.current) return;
    // Issue #4317 PR1: checked again after the mode's read — the worktree id alone does not tell an
    // old page (unmounted, or made again) from the one now registered with the same id.
    if (!handoffPageMayStart(registration)) return;
    if (attended) {
      // pr2d (PM Claude pr2c P3-2 (b)): a kill in flight keeps its confirmation (Issue #1171),
      // and the hand-off does not open over it (before, both were open).
      if (isKillPendingRef.current) return;
      if (!closeHandoffBy('page-end')) return;
      setKillTarget(null);
      openHandoff(target);
    } else {
      if (!closeHandoffBy('page-end')) return;
      setKillTarget(target);
    }
  }, [worktreeId, closeHandoffBy, openHandoff]);
  /** The DesktopHeader / mobile End: the active instance, snapshotted at press time. */
  const openActiveEnd = useCallback(async (): Promise<void> => {
    const instanceId = activeInstanceIdRef.current;
    const cliToolId = activeCliTabRef.current;
    const label = getActiveInstanceLabel(agentInstancesRef.current, instanceId, cliToolId);
    await openEnd({ cliToolId, instanceId, label });
  }, [openEnd]);
  /** The dialog's `onClose`: the dialog asked the rule already; the page asks again. */
  const closeHandoff = useCallback((): void => {
    closeHandoffBy('dialog');
  }, [closeHandoffBy]);
  /**
   * The existing stop for the hand-off's target (G-4's stop button), and how it ended. Issue #4317
   * PR2: stable (it reads the target and the stop as they are when pressed), since it is published
   * on the registration — a new identity per render would publish, and draw the page, again.
   */
  const stopSessionRef = useRef(stopSession);
  stopSessionRef.current = stopSession;
  const stopForHandoff = useCallback(
    async (operation?: HandoffPageOperation): Promise<SessionStopResult> => stopSessionRef.current(handoffTargetRef.current, operation),
    []
  );
  /**
   * Issue #4317 PR2: the dialog's host is beside the shell (`HandoffDialogHost`, outside the route and
   * the PC / phone branches), not in this page. The page publishes on its registration what the
   * dialog shows — its target, its close through the rule and its existing stop — and the host draws
   * the current registration's. Runs after the registration's effect (declared before), in the same
   * flush; a registration gone takes its view with it.
   */
  useEffect(() => {
    const registration = handoffRegistrationRef.current;
    if (registration === null) return;
    publishHandoffPageView(registration, { target: handoffTarget, onClose: closeHandoff, onStop: stopForHandoff });
  }, [handoffRegistration, handoffTarget, closeHandoff, stopForHandoff]);

  /** Issue #1171: cancel — a no-op while a kill POST is in flight (keeps target). */
  const handleKillCancel = useCallback((): void => {
    if (isKillPendingRef.current) return;
    setKillTarget(null);
  }, []);

  // ========================================================================
  // File Operation Handlers (for FileTreeView context menu)
  // ========================================================================

  /** Handle new file creation - open NewFileDialog (Issue #646) */
  const handleNewFile = useCallback((parentPath: string) => {
    newFileGenRef.current += 1;
    setNewFileParentPath(parentPath);
    setShowNewFileDialog(true);
  }, []);

  // Issue #4345 1c-2: which opening of the dialog a create request belongs to. Opening and
  // cancelling each start a new one; a request's outcome closes the dialog only while it is still
  // the opening that sent it (a later opening, and what is typed in it, is never touched).
  const newFileGenRef = useRef(0);
  const newFileInFlightGenRef = useRef<number | null>(null);
  /** Handle new file creation confirmation from NewFileDialog (Issue #646) */
  const handleNewFileConfirm = useCallback(async (finalName: string) => {
    // Issue #4345 1c-2: the dialog stays open while the request is out; a refusal (nothing sent)
    // leaves it open with the name and extension as typed, any other outcome closes it as before.
    const gen = newFileGenRef.current;
    if (newFileInFlightGenRef.current === gen) return;
    newFileInFlightGenRef.current = gen;
    const isCurrent = () => newFileGenRef.current === gen;
    const newPath = newFileParentPath ? `${newFileParentPath}/${finalName}` : finalName;

    try {
      // Issue #4345 1c: the file operations' 401 reaches the gateway before the alert.
      const response = await fetchForHandoffPage(
        handoffRegistrationRef,
        `/api/worktrees/${worktreeId}/files/${encodePathForUrl(newPath)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'file', content: '' }),
        }
      );
      if (!response.ok) {
        throw new Error('Failed to create file');
      }
      // File created successfully - trigger FileTreeView refresh
      setFileTreeRefresh(prev => prev + 1);
      if (isCurrent()) setShowNewFileDialog(false);
    } catch (err) {
      // A refusal (nothing sent) is no failure alert.
      if (isHandoffPageOperationRefused(err)) return;
      if (isCurrent()) setShowNewFileDialog(false);
      window.alert(tError('fileOps.failedToCreateFile'));
    } finally {
      if (newFileInFlightGenRef.current === gen) newFileInFlightGenRef.current = null;
    }
  }, [worktreeId, newFileParentPath, tError]);

  /** Handle new file dialog cancel (Issue #646) */
  const handleNewFileCancel = useCallback(() => {
    newFileGenRef.current += 1;
    setShowNewFileDialog(false);
  }, []);

  /** Handle new directory creation in FileTreeView */
  const handleNewDirectory = useCallback(async (parentPath: string) => {
    const dirName = window.prompt('Enter directory name:');
    if (!dirName) return;

    const newPath = parentPath ? `${parentPath}/${dirName}` : dirName;

    try {
      // Issue #4345 1c: the file operations' 401 reaches the gateway before the alert.
      const response = await fetchForHandoffPage(
        handoffRegistrationRef,
        `/api/worktrees/${worktreeId}/files/${encodePathForUrl(newPath)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'directory' }),
        }
      );
      if (!response.ok) {
        throw new Error('Failed to create directory');
      }
      // Directory created successfully - trigger FileTreeView refresh
      setFileTreeRefresh(prev => prev + 1);
    } catch (err) {
      // Issue #4345 1c-2: a refusal (nothing sent) is "nothing happened" — no alert.
      if (isHandoffPageOperationRefused(err)) return;
      console.error('[WorktreeDetailRefactored] Failed to create directory:', err);
      window.alert(tError('fileOps.failedToCreateDirectory'));
    }
  }, [worktreeId, tError]);

  /** Handle file/directory rename in FileTreeView */
  const handleRename = useCallback(async (path: string) => {
    const currentName = path.split('/').pop() || '';
    const newName = window.prompt('Enter new name:', currentName);
    if (!newName || newName === currentName) return;

    try {
      const response = await fetchForHandoffPage(
        handoffRegistrationRef,
        `/api/worktrees/${worktreeId}/files/${encodePathForUrl(path)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'rename', newName }),
        }
      );
      if (!response.ok) {
        throw new Error('Failed to rename');
      }
      // Renamed successfully - update file tab if the renamed file was open
      const parentDir = path.includes('/') ? path.substring(0, path.lastIndexOf('/') + 1) : '';
      tabsActions.onFileRenamed(path, `${parentDir}${newName}`);
      // Trigger FileTreeView refresh
      setFileTreeRefresh(prev => prev + 1);
    } catch (err) {
      // Issue #4345 1c-2: a refusal (nothing sent) is "nothing happened" — no alert.
      if (isHandoffPageOperationRefused(err)) return;
      console.error('[WorktreeDetailRefactored] Failed to rename:', err);
      window.alert(tError('fileOps.failedToRename'));
    }
  }, [worktreeId, tabsActions, tError]);

  /** Handle file/directory delete in FileTreeView */
  const handleDelete = useCallback(async (path: string) => {
    const name = path.split('/').pop() || path;
    if (!(await confirm({ description: tCommon('confirmDelete', { name }), variant: 'danger' }))) return;

    try {
      const response = await fetchForHandoffPage(
        handoffRegistrationRef,
        `/api/worktrees/${worktreeId}/files/${encodePathForUrl(path)}?recursive=true`,
        {
          method: 'DELETE',
        }
      );
      if (!response.ok) {
        throw new Error('Failed to delete');
      }
      // Issue #438: Close file tab if the deleted file was open
      tabsActions.onFileDeleted(path);
      // Trigger FileTreeView refresh
      setFileTreeRefresh(prev => prev + 1);
    } catch (err) {
      // Issue #4345 1c-2: a refusal (nothing sent) is "nothing happened" — no alert.
      if (isHandoffPageOperationRefused(err)) return;
      console.error('[WorktreeDetailRefactored] Failed to delete:', err);
      window.alert(tError('fileOps.failedToDelete'));
    }
  }, [worktreeId, tabsActions, tCommon, tError, confirm]);

  // Issue #314 / #499 Item 5: Show stop reason toast when pending (deferred from fetchCurrentOutput)
  useEffect(() => {
    if (pendingStopReason === 'stop_pattern_matched') {
      showToast(tAutoYes('stopPatternMatched'), 'info');
      setPendingStopReason(null);
    } else if (pendingStopReason === 'consecutive_errors') {
      showToast(tAutoYes('consecutiveErrorsStopped'), 'warning');
      setPendingStopReason(null);
    }
  }, [pendingStopReason, showToast, tAutoYes]);

  // [Issue #162] File operations hook (move dialog state management)
  const {
    moveTarget,
    isMoveDialogOpen,
    handleMove,
    handleMoveConfirm,
    handleMoveCancel,
  } = useFileOperations(
    worktreeId,
    () => setFileTreeRefresh(prev => prev + 1),
    (msg) => showToast(msg, 'success'),
    (msg) => showToast(msg, 'error'),
    // Issue #4345 1c: the move's 401 reaches the gateway, owned by this page's registration.
    handoffRegistrationRef
  );

  // Hidden file input ref for upload
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadTargetPathRef = useRef<string>('');

  /** Handle file upload from FileTreeView context menu [IMPACT-004] */
  const handleUpload = useCallback((targetDir: string) => {
    uploadTargetPathRef.current = targetDir;
    fileInputRef.current?.click();
  }, []);

  /** Handle file input change - perform actual upload */
  const handleFileInputChange = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Reset input for re-selection of same file
    e.target.value = '';

    const targetDir = uploadTargetPathRef.current;
    const ext = `.${file.name.split('.').pop()?.toLowerCase()}`;

    // Client-side validation
    if (!isUploadableExtension(ext)) {
      showToast(`Unsupported file type: ${ext}. Allowed: ${UPLOADABLE_EXTENSIONS.join(', ')}`, 'error');
      return;
    }

    const maxSize = getMaxFileSize(ext);
    if (file.size > maxSize) {
      showToast(`File too large. Maximum size: ${(maxSize / 1024 / 1024).toFixed(1)}MB`, 'error');
      return;
    }

    // Build form data
    const formData = new FormData();
    formData.append('file', file);

    // Upload API call [API-004] Using /upload/:path endpoint
    try {
      const uploadPath = targetDir || '.';
      // Issue #4345 1c: the upload's 401 reaches the gateway before its error body is read.
      const response = await fetchForHandoffPage(
        handoffRegistrationRef,
        `/api/worktrees/${worktreeId}/upload/${encodePathForUrl(uploadPath)}`,
        {
          method: 'POST',
          body: formData,
        }
      );

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const errorMessage = errorData?.error?.message || 'Failed to upload file';
        showToast(errorMessage, 'error');
        return;
      }

      const result = await response.json();
      showToast(`Uploaded: ${result.filename}`, 'success');

      // Refresh file tree [IMPACT-004]
      setFileTreeRefresh(prev => prev + 1);
    } catch (err) {
      // Issue #4345 1c-2: a refusal (nothing sent) is "nothing happened" — no toast.
      if (isHandoffPageOperationRefused(err)) return;
      console.error('[WorktreeDetailRefactored] Failed to upload:', err);
      showToast('Upload failed. Please try again.', 'error');
    }
  }, [worktreeId, showToast]);

  // Issue #278 / #2654: app-wide update state (AppUpdateProvider) for DesktopHeader/MobileTabBar
  const { hasUpdate } = useAppUpdate();

  // Auto-yes hook
  const { lastAutoResponse } = useAutoYes({
    worktreeId,
    cliTool: activeCliTab,
    isPromptWaiting: state.prompt.visible,
    promptData: state.prompt.data,
    autoYesEnabled,
    lastServerResponseTimestamp,
    serverPollerActive,
  });

  /** Retry loading all data after error */
  const handleRetry = useCallback(async (): Promise<void> => {
    setError(null);
    // Issue #2498: a deliberate retry rearms the ladder and drops the stale /
    // expired verdicts, so the attempt is judged on its own result rather than
    // on the run of failures that preceded it.
    setIsReconnecting(false);
    setIsAuthExpired(false);
    detailFailureCountRef.current = 0;
    detailRetryAttemptRef.current = 0;
    cancelDetailRetry();
    setLoading(true);
    const worktreeData = await fetchWorktree();
    if (worktreeData) {
      await Promise.all([fetchMessages(), fetchCurrentOutput()]);
    }
    setLoading(false);
  }, [fetchWorktree, fetchMessages, fetchCurrentOutput, cancelDetailRetry]);

  /**
   * Issue #2498: re-login entry point for an expired session.
   *
   * A hard navigation rather than `router.push` so the middleware re-evaluates
   * the cookie and the app shell is rebuilt authenticated — the same thing
   * LogoutButton does (`components/common/LogoutButton.tsx:32`).
   */
  const handleReLogin = useCallback((): void => {
    window.location.href = '/login';
  }, []);

  // Issue #2498: never leave a retry armed after unmount.
  useEffect(() => cancelDetailRetry, [cancelDetailRetry]);

  // ========================================================================
  // Visibility Change Recovery (Issue #246, Issue #266)
  // ========================================================================

  // Issue #923: extracted to the useVisibilityRecovery hook (throttle ref +
  // visibilitychange handler + listener registration effect). It re-syncs data
  // when the page returns to the foreground: full recovery (handleRetry) on
  // error, lightweight parallel re-fetch otherwise.
  useVisibilityRecovery({
    error,
    handleRetry,
    fetchWorktree,
    fetchMessages,
    fetchCurrentOutput,
    setError,
  });

  // ========================================================================
  // Effects
  // ========================================================================

  /** Initial data fetch on mount - runs only once */
  useEffect(() => {
    // Skip if already loaded to prevent re-triggering on dependency changes
    if (initialLoadCompletedRef.current) {
      return;
    }

    let isMounted = true;

    const loadInitialData = async () => {
      // Issue #839: Only show the full-screen loading indicator when there was no
      // cached worktree to display at mount. On a cache hit we keep rendering the
      // seeded data and revalidate silently in the background (SWR).
      if (!primedFromCacheRef.current) {
        setLoading(true);
      }
      // Parallel: fetch worktree, messages, and current output simultaneously.
      // fetchMessages/fetchCurrentOutput handle missing worktree gracefully.
      await Promise.all([
        fetchWorktree(),
        fetchMessages(),
        fetchCurrentOutput(),
      ]);
      if (isMounted) {
        setLoading(false);
        initialLoadCompletedRef.current = true;
      }
    };

    loadInitialData();

    return () => {
      isMounted = false;
    };
  }, [fetchWorktree, fetchMessages, fetchCurrentOutput]);

  /**
   * Poll for current output and worktree status at adaptive intervals.
   *
   * Issue #736: cadence was previously gated on the removed terminal reducer
   * slice's isActive flag. It now derives the active/idle switch from the active
   * CLI's running flag (`worktree.sessionStatusByCli[activeCliTab].isRunning`), refreshed
   * by `fetchWorktree()` inside this same loop — preserving the prior adaptive
   * behavior without the terminal reducer slice.
   */
  const activeCliRunning = worktree?.sessionStatusByCli?.[activeCliTab]?.isRunning ?? false;
  useEffect(() => {
    // Issue #2498: only the initial load gates the poll now. It used to also
    // stop on `error`, which is what turned one failed tick on a phone in a
    // tunnel into a permanent dead end: the screen became ErrorDisplay and
    // nothing was left running to notice the signal coming back. Polling
    // through the failure is the auto-recovery — `fetchWorktree` clears every
    // failure verdict on its first success.
    if (loading) return;

    const pollingInterval = activeCliRunning
      ? ACTIVE_POLLING_INTERVAL_MS
      : IDLE_POLLING_INTERVAL_MS;

    const pollData = async () => {
      // Issue #4145: nothing is looking, so nothing is asked. useVisibilityRecovery
      // reads at once on the way back, and the interval is still running if its
      // throttle skips that read. Automatic answers do not depend on this poll: they
      // come from the server (see useAutoYes).
      if (document.visibilityState === 'hidden') return;
      // Issue #744: `state.messages` is consumed ONLY by the mobile MobileContent
      // path; on PC each terminal split fetches its own history independently via
      // `useSplitMessages`. Polling `fetchMessages()` on PC would double-fetch the
      // active CLI's messages for a result nothing renders, so it is gated to
      // mobile. The non-poll call sites (initial load, activeCliTab/showArchived/
      // limit change, handleMessageSent, visibilitychange recovery) keep calling
      // fetchMessages() unconditionally, so `state.messages` is still populated on
      // PC for an immediate mobile-switch and search.
      const tasks: Array<Promise<unknown>> = [fetchCurrentOutput(), fetchWorktree()];
      if (isMobile) {
        tasks.push(fetchMessages());
      }
      await Promise.all(tasks);
      // Issue #1816: the task/verification surfaces ride THIS loop rather than
      // starting one of their own. The tick is only an opportunity — the
      // consuming hook throttles itself — but it means there is exactly one
      // cadence on this screen to reason about.
      setPollTick((tick) => tick + 1);
    };

    const intervalId = setInterval(pollData, pollingInterval);

    return () => clearInterval(intervalId);
  }, [loading, fetchCurrentOutput, fetchWorktree, fetchMessages, activeCliRunning, isMobile]);

  /**
   * Issue #902 (案1): re-seed the FULL per-instance auto-yes map whenever the
   * active worktree changes OR its real instance roster becomes ready
   * (`rosterReady`). `fetchAutoYesStates` is keyed to `worktreeId`, so this fires
   * once on mount, once per branch switch (immediately, restoring primary +
   * alias before the next poll), and once more when the worktree's true roster
   * arrives. Paired with the 案2 map-clear in the worktreeId reset effect, the
   * server stays the single source of truth and stale cross-worktree values
   * never linger — fixing the alias-stuck-OFF reset and the primary flicker.
   */
  useEffect(() => {
    void fetchAutoYesStates();
  }, [worktreeId, rosterReady, fetchAutoYesStates]);

  /**
   * Issue #3723: while any instance is armed, re-read the same whole-worktree
   * map every {@link AUTO_YES_CONTRACT_REFRESH_MS}. It replaces the map
   * wholesale, so its `blockedByContract` overwrites the value the
   * current-output poll carries forward — a contract that started sets it, one
   * that ended clears it.
   *
   * Issue #3730: also while any instance shows a restart notice, though every
   * instance is OFF — otherwise an alias's notice outlives its deadline (and a
   * re-enable from the CLI) for as long as the screen stays open.
   */
  useEffect(() => {
    if (!anyAutoYesEnabled && !anyAutoYesReleasedByRestart) return;
    const intervalId = setInterval(() => {
      // Issue #4145: as the detail poll. The next tick after coming back re-reads.
      if (document.visibilityState === 'hidden') return;
      void fetchAutoYesStates();
    }, AUTO_YES_CONTRACT_REFRESH_MS);
    return () => clearInterval(intervalId);
  }, [anyAutoYesEnabled, anyAutoYesReleasedByRestart, fetchAutoYesStates]);

  /** Sync layout mode with viewport size */
  useEffect(() => {
    actions.setLayoutMode(isMobile ? 'tabs' : 'split');
  }, [isMobile, actions]);

  // ========================================================================
  // Computed Values
  // ========================================================================

  /** Derive worktree status - consistent with sidebar display */
  const worktreeStatus = useMemo<WorktreeStatus>(
    () => deriveWorktreeStatus(worktree, state.error.type !== null, activeCliTab),
    [worktree, state.error.type, activeCliTab]
  );

  /** Current active tab for mobile view */
  const activeTab = useMemo<MobileTab>(
    () => state.layout.mobileActivePane,
    [state.layout.mobileActivePane]
  );

  // Note (Issue #727): PC no longer uses `state.layout.leftPaneTab`. The
  // mobile MobileContent still consumes it via the mobile path. The reducer
  // value remains for backward compatibility.

  /** Display name for worktree */
  const worktreeName = worktree?.name ?? DEFAULT_WORKTREE_NAME;

  // ========================================================================
  // Issue #438: File panel loading callbacks (memoized for FilePanelSplit)
  // ========================================================================

  // [Issue #675, #683] tabsActions is stable (useMemo-wrapped, all fns are useCallback with [])
  const handleLoadContent = useCallback((path: string, content: FileContent) => {
    tabsActions.dispatch({ type: 'SET_CONTENT', path, content });
  }, [tabsActions]);

  const handleLoadError = useCallback((path: string, errorMsg: string) => {
    tabsActions.dispatch({ type: 'SET_ERROR', path, error: errorMsg });
  }, [tabsActions]);

  const handleSetLoading = useCallback((path: string, isLoading: boolean) => {
    tabsActions.dispatch({ type: 'SET_LOADING', path, loading: isLoading });
  }, [tabsActions]);

  // [Issue #469] isDirty state change callback for file content polling control
  const handleDirtyChange = useCallback((path: string, isDirty: boolean) => {
    tabsActions.dispatch({ type: 'SET_DIRTY', path, isDirty });
  }, [tabsActions]);


  // ========================================================================
  // Task contract / verification (Issue #1816)
  // ========================================================================

  /**
   * One instance for the whole screen: the header chip and the Verification
   * pane read the same object, so mounting both does not double the requests.
   * Suspended until the detail screen itself has loaded — there is nothing to
   * show next to a spinner or an error page.
   */
  const verification = useWorktreeVerification({
    worktreeId,
    refreshToken: pollTick,
    enabled: !loading && !error,
  });

  // ========================================================================

  return {
    activeActivity,
    activeCliTab,
    activeInstanceId,
    activeTab,
    agentInstances,
    autoYesEnabled,
    autoYesExpiresAt,
    autoYesBlockedByContract,
    autoYesNotAnswering,
    autoYesReleasedByRestart,
    autoYesAnswerMode,
    autoYesStateMap,
    diffContent,
    diffFilePath,
    disableAutoFollow,
    displayedInstances,
    error,
    fetchCurrentOutput,
    fileInputRef,
    fileSearch,
    fileTreeRefresh,
    handleActivityOpen,
    handleActivityToggle,
    handleAgentInstancesChange,
    handleAutoYesToggle,
    handleCloseDiff,
    handleDelete,
    handleDiffSelect,
    handleDirtyChange,
    handleEditorSave,
    handleFileInputChange,
    handleFilePanelSave,
    handleFilePathClick,
    handleFileSelect,
    handleHistoryDisplayLimitChange,
    handleHistoryUserOnlyChange,
    handleInfoClick,
    handleInfoModalClose,
    handleInsertConsumed,
    handleInsertConsumedSingle,
    handleInsertToMessage,
    handleInsertToSplit,
    handleKillCancel,
    handleKillConfirm,
    openKillConfirm,
    openActiveKillConfirm,
    killTarget,
    // Issue #4227 (G-4): the hand-off before ending, for the screens that render it.
    openActiveEnd,
    openEnd,
    handoffTarget,
    closeHandoff,
    stopForHandoff,
    handoffRegistration,
    /**
     * Issue #4345 1c: this page's registration holder, for what the page draws
     * (`HandoffPageOwnerContext`): its requests report their 401 under the registration held when
     * each leaves.
     */
    handoffOwner: handoffRegistrationRef,
    /**
     * Issue #4317 PR1: the dialog is not drawn (unmounted, never hidden with `isOpen={false}`) while
     * the registry holds the session expired, until the current page's authenticated read. 再指示 2:
     * the registry alone — this page's own `isAuthExpired` (an answer of a registration no longer
     * current included) draws the page's re-login notice only.
     */
    handoffAuthExpired: handoffRegistry.authExpired,
    isKillPending,
    handleLoadContent,
    handleLoadError,
    handleMessageSent,
    handleMobileFileViewerClose,
    handleMobileTabChange,
    handleMove,
    resetFileTreeView,
    handleMoveCancel,
    handleMoveConfirm,
    handleNewDirectory,
    handleNewFile,
    handleNewFileCancel,
    handleNewFileConfirm,
    handleOpenFile,
    handlePromptDismiss,
    handlePromptRespond,
    handleRename,
    handleReLogin,
    handleRetry,
    handleSetLoading,
    handleShowArchivedChange,
    handleUpload,
    handleVibeLocalContextWindowChange,
    rosterReady,
    instanceSelectionRequest,
    acknowledgeInstanceSelection,
    cancelInstanceSelectionRequest,
    handleVibeLocalModelChange,
    hasUpdate,
    historyDisplayLimit,
    historySubTab,
    historyUserOnly,
    isAuthExpired,
    isInfoModalOpen,
    isMobile,
    isMoveDialogOpen,
    isReconnecting,
    isSelectionListActive: paneGate.isSelectionListActive,
    isPagerActive: paneGate.isPagerActive,
    // Issue #5036: MobilePromptSheet's `screenUnreadable`.
    promptScreenUnreadable,
    // Issue #2870: MobilePromptSheet's `answerable`.
    promptAnswerable,
    // Issue #3397: MobilePromptSheet's `autoYesEnterSent`.
    promptAutoYesEnterSent,
    // Issue #3821: whether the phone's sheet is drawn under Auto-Yes.
    promptAutoYesDecision,
    // Issue #2809: the docked pad's Enter gate on a plan review.
    offersPlanApprove: paneGate.offersPlanApprove,
    // Issue #3758: the docked pad's "terminal action needed (trust)" notice.
    isTrustConfirmationActive: paneGate.isTrustConfirmationActive,
    // Issue #2592: the phone composer's permission-mode control.
    isDismissablePanelActive: paneGate.isDismissablePanelActive,
    isUnclassifiedActive: paneGate.isUnclassifiedActive,
    sessionStatus: paneGate.sessionStatus,
    agentMode: paneGate.agentMode,
    // Issue #3179: the phone's docked controls stand down while it is set.
    startingSince: paneGate.startingSince,
    lastAutoResponse,
    loading,
    makeAutoYesToggleHandler,
    mobileFileViewerPath,
    mobileSelectedAgents,
    moveTarget,
    newFileParentPath,
    openMobileDrawer,
    pendingInsertText,
    pendingInsertTextMap,
    selectedAgents,
    // Issue #3305: the docked selection-list pad's controls (see the state).
    selectionListReading,
    setActiveInstanceId,
    setFocusedSplitIndex,
    setHistorySubTab,
    setWorktree: handleWorktreeUpdate,
    showArchived,
    showNewFileDialog,
    showToast,
    state,
    tCommon,
    tWorktree,
    tabsActions,
    tabsState,
    toggleInstanceVisible,
    vibeLocalContextWindow,
    verification,
    vibeLocalModel,
    visibleInstanceIds,
    worktree,
    worktreeName,
    worktreeStatus,
  };
}
