/**
 * useTerminalPanePolling hook (Issue #728)
 *
 * Per-(worktreeId, cliToolId) terminal output polling for the PC split layout.
 * Each `TerminalSplitPane` owns one of these so split 0 (Claude) and split 1
 * (Codex) fetch their own /current-output independently.
 *
 * What it owns:
 *  - terminal output / realtimeSnippet / isRunning / isThinking / sessionStatus
 *  - prompt state (visible / data / answering / messageId)
 *  - isSelectionListActive (Issue #473 navigation buttons)
 *  - attaching flag (R3-006): true until first successful fetch resolves, or
 *    until the server says the session is another server's (Issue #3334)
 *  - autoScroll (per-pane)
 *  - screenUnreadable: the screen held is not the current one, because tmux does
 *    not answer, and when it was last read (Issue #5036)
 *
 * What it intentionally does NOT own:
 *  - Auto-Yes state — globally keyed by activeCliTab (mobile/header level)
 *  - History messages — globally keyed by activeCliTab
 *  - lastServerResponseTimestamp / serverPollerActive
 *
 * Polling lifecycle mirrors `useFilePolling`:
 *  - setInterval cadence switches between ACTIVE / IDLE based on isRunning
 *  - pauses when document.visibilityState === 'hidden'
 *  - re-fetches once on visibility becoming visible
 *
 * Stale-response guard: a request id is bumped per fetch; older promises
 * that resolve out of order are dropped (mirrors the WorktreeDetailRefactored
 * activeCliTabRef pattern but per-pane).
 */

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CLIToolType } from '@/lib/cli-tools/types';
import type { LivePromptData } from '@/types/models';
import type {
  AgentSessionContextView,
  AgentSessionDiffFileView,
  AgentSessionDiffView,
  AgentSessionSnapshot,
  AgentSessionView,
} from '@/types/agent-session';
import { useRealtime } from '@/hooks/useRealtimeConnection';
import type { RealtimeEvent, TerminalSnapshotEvent, SessionStatusEvent } from '@/lib/realtime/types';
import { extractLiveComposerText } from '@/lib/detection/composer-text';
import { buildRealtimeSnippet } from '@/lib/realtime-snippet';
import { detectAgentMode } from '@/lib/detection/agent-mode';
import type { CurrentOutputResponseBody } from '@/lib/session/current-output-types';
import { promptFingerprint } from '@/hooks/usePromptStuckCounter';
import { AGENT_MODE_UNKNOWN, type AgentMode } from '@/types/cli-tool-contracts';
import { PANE_GATE_NOTHING_ARRIVED, type PaneGateState } from '@/lib/session/pane-gate-state';
import {
  isAutoYesEnterSentToCurrentPrompt,
  type AutoYesEnterFallbackReading,
} from '@/lib/polling/auto-yes-enter-sent';
import { laterAutoYesDecision, type AutoYesDecisionPublished } from '@/types/auto-yes-decision';
import { useHandoffPageOwner } from '@/hooks/useHandoffPageOwner';
import { fetchForHandoffPage } from '@/lib/handoff/page-owner';
import { SESSION_STATE_UNREADABLE_CODE } from '@/lib/session/session-state-unreadable';
import {
  DETAIL_PANE_POLLING_CADENCE,
  isGeneratingStatus,
  selectPanePollIntervalMs,
  type PanePollingCadence,
} from '@/config/pane-polling-cadence';

/**
 * The `code` of the `/current-output` 409 for a session another CommandMate
 * server owns (Issue #2865). Spelled out because the server's constant sits
 * next to the tmux gateway, which a client bundle must not import; pinned to it
 * by `tests/unit/hooks/useTerminalPanePolling-foreign-session-3334.test.ts`.
 */
export const FOREIGN_SESSION_ERROR_CODE = 'session_owned_by_other_server';

/**
 * Whether a failed response is that 409's body. Never throws. Shared with the
 * worktree screen's parent poll (`useWorktreeDetailController`), which reads
 * the same route.
 */
export async function isForeignSessionResponse(response: Response): Promise<boolean> {
  return (await failureCodeOf(response)) === FOREIGN_SESSION_ERROR_CODE;
}

/** The `code` of a failed response's body, or undefined. Never throws. Reads the body. */
async function failureCodeOf(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null ? (body as { code?: unknown }).code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Issue #2511: the numbers now live in `config/pane-polling-cadence` so the
 * `/sessions` tile grid can declare a different profile without touching this
 * hook's behaviour. Re-exported unchanged — these three names are what the
 * worktree screen's tests and `tests/integration/ws-realtime-fallback` read.
 */
export const ACTIVE_POLLING_INTERVAL_MS = DETAIL_PANE_POLLING_CADENCE.activeMs;
export const IDLE_POLLING_INTERVAL_MS = DETAIL_PANE_POLLING_CADENCE.idleMs;

/**
 * Issue #1120: while a live WebSocket connection is established the terminal
 * output streams via `terminal_snapshot` push, so the HTTP poll is throttled to
 * a slow fallback that only recovers if push delivery stalls.
 */
export const WS_CONNECTED_POLLING_INTERVAL_MS = DETAIL_PANE_POLLING_CADENCE.wsFallbackMs;
/** Push is unhealthy when no terminal snapshot heartbeat arrives in this window. */
export const WS_PUSH_STALE_AFTER_MS = 5000;
/** Require two consecutive low-confidence frames before exposing escape controls. */
export const UNCLASSIFIED_CONFIRMATION_COUNT = 2;
export const UNCLASSIFIED_CONFIRMATION_DELAY_MS = 500;

/**
 * What a pane reports before it has heard anything (Issue #2042).
 *
 * A module-level constant rather than a fresh object per pane: it is the value
 * every claude, codex, gemini and copilot pane holds forever, and a new
 * `{ session: null, context: null }` on each render would break the memo of
 * every consumer that takes it as a prop.
 */
const EMPTY_AGENT_SESSION: AgentSessionSnapshot = { session: null, context: null, diff: null };

/**
 * A string that changes exactly when the rendered agent-session values do.
 *
 * Compared against the previous one so a poll that repeats the same numbers —
 * which is every poll between turns, at 2s intervals, on every open split —
 * keeps the same object identity and re-renders nobody. Only the fields that
 * reach a surface are in it: `at` and `sessionAt` move on every frame the agent
 * sends and change no pixel.
 */
function agentSessionSignature(snapshot: AgentSessionSnapshot): string {
  const s = snapshot.session;
  const c = snapshot.context;
  const d = snapshot.diff;
  return JSON.stringify([
    s?.title ?? null,
    s?.agent ?? null,
    s?.model ?? null,
    s?.cost ?? null,
    s?.tokens ?? null,
    c?.tokens ?? null,
    c?.limit ?? null,
    c?.percent ?? null,
    // Issue #2043. The file *names* and counts, not `filesAt` or `at`: those
    // move on frames that change no pixel, which is the whole point of this
    // signature. `revertedMessageId` is in because it flips the panel between
    // offering revert and offering unrevert.
    d?.turnMessageId ?? null,
    d?.revertedMessageId ?? null,
    d?.files.map(diffFileSignature) ?? null,
    d?.revertedFiles.map(diffFileSignature) ?? null,
  ]);
}

/** The fields of one diff row that reach a surface. `patch` does not — it is
 * only read when a row is clicked, and it is the largest field on the payload. */
function diffFileSignature(file: AgentSessionDiffFileView): string {
  return `${file.file ?? ''}:${file.status ?? ''}:${file.additions}:${file.deletions}`;
}

/**
 * Issue #3821: whether two prompts approve the same thing, as far as the
 * client can tell — the `approvalTarget` as published, cursor included (a moved
 * cursor reads as another, which only opens the panel).
 */
function sameApprovalTarget(a: unknown, b: unknown): boolean {
  const targetOf = (data: unknown): unknown =>
    data !== null && typeof data === 'object' ? (data as { approvalTarget?: unknown }).approvalTarget ?? null : null;
  return targetOf(a) === targetOf(b);
}

/**
 * Extends {@link PaneGateState} (Issue #3304): the per-target frame facts are
 * one list shared with the worktree screen's controller, so both surfaces start
 * from, and fall back to, the same "nothing has arrived" values. The members
 * are re-declared below only to keep their documentation where they are read.
 */
export interface PaneTerminalState extends PaneGateState {
  output: string;
  realtimeSnippet: string;
  /**
   * A tmux session exists for this pane and is healthy — NOT "the agent is
   * generating" (Issue #2238).
   *
   * The chain is `/current-output` -> `cliTool.isRunning()` ->
   * `isClaudeRunning()` -> `hasSession()` + `isSessionHealthy()`, and every one
   * of those links is a question about the session rather than about the turn.
   * Read {@link sessionStatus} for the generating verdict.
   */
  isRunning: boolean;
  isThinking: boolean;
  /**
   * The merged status verdict this pane's session last published, or `''`
   * before the first poll resolves (Issue #2238).
   *
   * Value domain is `SessionStatus` from `@/lib/detection/status-detector` —
   * `'idle' | 'ready' | 'running' | 'waiting'` — typed as a plain `string`
   * because that is how `CurrentOutputPayload.sessionStatus` publishes it, and
   * narrowing here would claim a guarantee the wire does not make.
   *
   * **Both delivery paths carry it** since Issue #2240: `terminal_snapshot` (the
   * WebSocket push) publishes the very `buildCurrentOutput` field the HTTP poll
   * returns, so the pane's verdict no longer depends on a poll having landed
   * first. Before that the push had no `sessionStatus` member and this field sat
   * at whatever the last poll said — which, on a pane whose first frame arrives
   * by push, meant `''` for up to a whole fallback-poll interval
   * ({@link WS_CONNECTED_POLLING_INTERVAL_MS}) with a turn already running.
   */
  sessionStatus: string;
  isSelectionListActive: boolean;
  /**
   * Issue #1017: Codex pager / edit-previous mode (a subset of
   * isSelectionListActive). Drives the pager-specific keys in NavigationButtons.
   */
  isPagerActive: boolean;
  /**
   * Issue #2369: a dismiss-only overlay is on the pane — `Esc to close` and
   * nothing else.
   *
   * Disjoint from {@link isSelectionListActive} rather than a subset of it
   * (which {@link isPagerActive} is): the panel has no highlight, so the arrow
   * pad would be as wrong on it as the answer keys were. The chat surface draws
   * a single Esc button from this.
   *
   * Applied with no dwell counter, unlike {@link isUnclassifiedActive} below:
   * this is a POSITIVE reading of a footer the tool drew, not the absence of
   * one, so a single frame carrying it is evidence and a single frame without it
   * is the panel having closed.
   */
  isDismissablePanelActive: boolean;
  /**
   * Issue #1017: the session is interactive but detection could not classify the
   * frame (status 'running', reason 'default') — i.e. stuck in an unrecognized TUI
   * mode. Gates the detection-independent Esc/q escape hatch. Deliberately false
   * during normal generation (which is 'thinking_indicator') and at an idle input
   * prompt ('ready'), so the hatch never appears where 'q' would insert text.
   */
  isUnclassifiedActive: boolean;
  /**
   * Text sitting unsent in the CLI's composer, or `''` (Issue #1879).
   *
   * Derived on the client from the frame this pane already holds, by the same
   * `extractLiveComposerText` the server runs for `capture --json`. Deriving rather
   * than reading a payload field is what keeps the two delivery paths equal:
   * `terminal_snapshot` (the WebSocket push, which carries the frame and a fixed
   * set of flags) and `/current-output` (the HTTP poll, throttled to 15s while
   * push is healthy) would otherwise disagree for up to that whole window — the
   * bar would linger after a Clear, or not appear until the fallback poll.
   *
   * Empty for every state other than real content — in particular for the dim
   * placeholder a CLI paints into an EMPTY composer (Claude's rotating
   * suggestion, codex's `Ask Codex to do anything` since #1890), which is the
   * whole reason the extraction reads the raw ANSI frame rather than the
   * rendered text. Empty too for a codex composer left above a dialog that has
   * opened below it (Issue #3927): [Clear] cannot reach it and [Run]'s Enter
   * would land in the dialog.
   */
  composerText: string;
  /**
   * The permission mode this pane's agent is in, or `'unknown'` (Issue #2592).
   *
   * Derived on the client from the frame this pane already holds, by the same
   * `detectAgentMode` the server runs for `/current-output`. Deriving rather
   * than reading a payload field is deliberate and is exactly the reasoning
   * {@link composerText} records: `terminal_snapshot` (the WebSocket push) and
   * `/current-output` (the HTTP poll, throttled to 15s while push is healthy)
   * both carry the FRAME, so a value computed from the frame is equal on both
   * paths by construction. A field carried by only one of them is blank for up
   * to a whole fallback-poll interval on a pane whose first frame arrives by the
   * other one — which is the defect #2240 fixed for `sessionStatus` and which
   * #2592 explicitly asks not to re-enter.
   *
   * `'unknown'` — never `''` and never `'default'` — is the value for a tool
   * with no mode cycle (opencode / vibe-local / gemini), for a dead session, and
   * for a frame whose footer said nothing. See `AGENT_MODE_UNKNOWN`: four of the
   * five tools that HAVE modes draw nothing at all in their base mode, so
   * "no row" cannot be read as "default" without lying about the other four.
   */
  agentMode: AgentMode;
  /**
   * Epoch ms this pane's agent began launching, while it is still starting,
   * else null (Issue #3179).
   *
   * Straight from the server (`CurrentOutputPayload.startingSince`, carried by
   * the push too). The surfaces show "<agent> を起動中…" in place of the pane
   * and keep the pads, the answer sheet, the stop button and the mode control
   * down while it is non-null. Null on a server that predates the field, which
   * is the pre-#3179 screen.
   */
  startingSince: number | null;
  attaching: boolean;
  autoScroll: boolean;
}

export interface PanePromptState {
  visible: boolean;
  /** Issue #1738: may be the degraded structured form published since #1725. */
  data: LivePromptData | null;
  messageId: string | null;
  answering: boolean;
  /**
   * Issue #2870: the status API's `promptAnswerable` for this window — whether
   * `/prompt-response` would answer it. Undefined when not judged.
   */
  answerable?: boolean;
  /**
   * Issue #3397: Auto-Yes sent its Enter to this window
   * (`autoYes.lastEnterFallback` / the push's `autoYesEnterFallback`, read by
   * `isAutoYesEnterSentToCurrentPrompt`). Carried exactly like
   * {@link answerable}; false when not known.
   */
  autoYesEnterSent?: boolean;
  /**
   * Issue #3821: the server's decision about this window (`autoYesDecision`
   * on the poll and on the push). Undefined when no delivery path carried one
   * for it, which the panel's gate reads as "not answering".
   */
  autoYesDecision?: AutoYesDecisionPublished;
}

/**
 * Fields whose name, optionality and type match `CurrentOutputResponseBody`
 * (Issue #3229). Every one is optional here: a server older than the field
 * omits it. `promptData` and `structuredEvents` stay hand-written below
 * because this pane reads a narrower shape than the payload carries.
 */
type CurrentOutputResponse = Partial<
  Pick<
    CurrentOutputResponseBody,
    | 'isRunning'
    | 'cliToolId'
    /** Issue #2238: the merged generating verdict. See {@link PaneTerminalState.sessionStatus}. */
    | 'sessionStatus'
    | 'isPromptWaiting'
    /** Issue #2870. See {@link PanePromptState.answerable}. */
    | 'promptAnswerable'
    | 'fullOutput'
    | 'realtimeSnippet'
    | 'thinking'
    | 'isSelectionListActive'
    | 'isPagerActive'
    /** Issue #2369: absent on a daemon older than the field. */
    | 'isDismissablePanelActive'
    | 'isUnclassifiedActive'
    /** Issue #3179. See {@link PaneTerminalState.startingSince}. */
    | 'startingSince'
    /** Issue #3397: only `lastEnterFallback` is read. See {@link PanePromptState.autoYesEnterSent}. */
    | 'autoYes'
    /** Issue #3821. See {@link PanePromptState.autoYesDecision}. */
    | 'autoYesDecision'
  >
> & {
  promptData?: LivePromptData;
  /**
   * Issue #2042: the two blocks that describe the conversation rather than the
   * screen. Only the two this pane renders are declared — the payload carries a
   * dozen more and none of them belong to a terminal pane.
   *
   * Optional at every level because a server older than #2040 / #2042 sends
   * neither, and `undefined` there means "this daemon predates the field".
   */
  structuredEvents?: {
    session?: AgentSessionView | null;
    sessionContext?: AgentSessionContextView | null;
    /** Issue #2043. opencode only; absent on every other tool and every older daemon. */
    sessionDiff?: AgentSessionDiffView | null;
  };
};

export interface UseTerminalPanePollingOptions {
  worktreeId: string;
  cliToolId: CLIToolType;
  /**
   * Issue #869: agent instance id for this pane. Defaults to the primary
   * instance (`=== cliToolId`), in which case the request is identical to the
   * pre-#869 behavior. Additional instances (e.g. `claude-2`) target their own
   * session via the `instance` query param.
   */
  instanceId?: string;
  /** When false the poller is suspended (e.g. parent unmounted / error state). */
  enabled?: boolean;
  /**
   * Issue #2511: which polling profile this pane belongs to.
   *
   * Defaults to {@link DETAIL_PANE_POLLING_CADENCE} — the worktree screen's, and
   * the only one this hook had before — so every existing caller keeps the
   * cadence it was written against. `/sessions` tiles pass
   * `TILE_PANE_POLLING_CADENCE`; see `config/pane-polling-cadence` for what
   * differs and why.
   */
  cadence?: PanePollingCadence;
}

/**
 * The pane holds a screen that is not the current one: `/current-output` answered
 * that tmux could not be asked (Issue #5036).
 */
export interface PaneScreenUnreadable {
  /**
   * Epoch ms (this browser's clock) a screen of the current target was last
   * applied, or null when none has been.
   */
  lastReadAt: number | null;
}

export interface UseTerminalPanePollingReturn {
  terminal: PaneTerminalState;
  prompt: PanePromptState;
  /**
   * Issue #5036: null while the screen is being read. Kept outside
   * {@link PaneTerminalState}: nothing about the screen changes while it is set.
   */
  screenUnreadable: PaneScreenUnreadable | null;
  /**
   * What this pane's agent says about the conversation it is in (Issue #2042).
   *
   * `{ session: null, context: null }` for every tool that publishes none — all
   * of them but opencode — and for a server that predates the fields. Refreshed
   * only when a rendered value actually changed, so a poll that repeats the same
   * numbers does not hand the consumer a new object to re-render on.
   */
  agentSession: AgentSessionSnapshot;
  setAutoScroll: (next: boolean) => void;
  setPromptAnswering: (answering: boolean) => void;
  clearPrompt: () => void;
  /** Manually refresh; useful after sending a message / prompt response. */
  refresh: () => Promise<void>;
}

export function useTerminalPanePolling({
  worktreeId,
  cliToolId,
  instanceId,
  enabled = true,
  cadence = DETAIL_PANE_POLLING_CADENCE,
}: UseTerminalPanePollingOptions): UseTerminalPanePollingReturn {
  // Resolve to the primary instance when omitted (instanceId === cliToolId).
  const resolvedInstanceId = instanceId ?? cliToolId;
  // Issue #4345 1c: the worktree page's registration holder (none outside a worktree page: the
  // sessions view's tiles report nothing).
  const handoffOwner = useHandoffPageOwner();
  const [terminal, setTerminal] = useState<PaneTerminalState>(() => ({
    output: '',
    realtimeSnippet: '',
    isRunning: false,
    isThinking: false,
    // Issue #3304: sessionStatus, the four flags, agentMode and startingSince.
    ...PANE_GATE_NOTHING_ARRIVED,
    composerText: '',
    attaching: true,
    autoScroll: true,
  }));

  const [prompt, setPrompt] = useState<PanePromptState>(() => ({
    visible: false,
    data: null,
    messageId: null,
    answering: false,
  }));

  // Issue #2042: what the agent says about its own conversation. Its own state
  // rather than a member of `terminal`, because it is not on the terminal's
  // update path: `applySnapshot` is shared with the WebSocket push, and a push
  // carries a screen and no `structuredEvents` at all — folding this in there
  // would blank the cost every time a snapshot streamed in.
  const [agentSession, setAgentSession] = useState<AgentSessionSnapshot>(
    EMPTY_AGENT_SESSION
  );

  // Stale-response guard. Bump on every fetch; ignore older resolutions.
  const requestIdRef = useRef(0);

  // Issue #5036. The refs are what the callbacks read; the state is what renders,
  // and it is set only when the value changes, so a run of 503s renders once.
  const [screenUnreadable, setScreenUnreadable] = useState<PaneScreenUnreadable | null>(null);
  const screenUnreadableRef = useRef<PaneScreenUnreadable | null>(null);
  const lastReadAtRef = useRef<number | null>(null);
  // Screens applied so far, and the newest request the server has answered (or
  // that a target change wrote off): what makes a 503 too old to say anything.
  const appliedCountRef = useRef(0);
  const answeredRequestIdRef = useRef(0);
  const publishScreenUnreadable = useCallback((next: PaneScreenUnreadable | null): void => {
    if (screenUnreadableRef.current === next) return;
    screenUnreadableRef.current = next;
    setScreenUnreadable(next);
  }, []);
  // The cliToolId active when the in-flight request was started. Even if the
  // requestId race protects against ordering inversions within the same CLI,
  // we also need to drop responses that landed under a different CLI.
  const inFlightCliToolRef = useRef<CLIToolType>(cliToolId);
  inFlightCliToolRef.current = cliToolId;
  // Issue #869: also drop responses that landed under a different instance (two
  // splits may share a CLI tool but differ by instance).
  const inFlightInstanceRef = useRef<string>(resolvedInstanceId);
  inFlightInstanceRef.current = resolvedInstanceId;
  // Issue #2559: false once the pane has unmounted. The poll effect's cleanup
  // stops the interval, not a fetch already out, so without this a response
  // settling after unmount still reached setTerminal / setPrompt /
  // setAgentSession (same hole as useSplitMessages). Set in the effect body so
  // StrictMode's unmount → remount leaves it true.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // promptVisible is read inside fetchCurrentOutput; keep it as a ref so the
  // fetchCurrentOutput callback identity stays stable across prompt visibility
  // changes. This mirrors the WorktreeDetailRefactored pattern.
  const promptVisibleRef = useRef(prompt.visible);
  promptVisibleRef.current = prompt.visible;

  // Issue #1120: realtime push integration. Terminal output streams via
  // `terminal_snapshot` while a session generates; `version` guards against
  // out-of-order deliveries (parity with the poll's requestId stale-guard).
  const { connected, subscribe, unsubscribe, addListener } = useRealtime();
  const lastSnapshotVersionRef = useRef(0);
  const unclassifiedCountRef = useRef(0);
  const unclassifiedSinceRef = useRef<number | null>(null);
  const pushStaleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pushHealthy, setPushHealthy] = useState(false);

  const markPushHealthy = useCallback(() => {
    setPushHealthy(true);
    if (pushStaleTimerRef.current !== null) {
      clearTimeout(pushStaleTimerRef.current);
    }
    pushStaleTimerRef.current = setTimeout(() => {
      pushStaleTimerRef.current = null;
      setPushHealthy(false);
    }, WS_PUSH_STALE_AFTER_MS);
  }, []);

  /**
   * Apply a normalized output snapshot (from a poll response or a WS push) to the
   * terminal / prompt state. Shared so push and poll behave identically.
   */
  const applySnapshot = useCallback(
    (data: {
      fullOutput?: string;
      realtimeSnippet?: string;
      isRunning?: boolean;
      /**
       * Issue #2238, and still optional after #2240 gave the push a
       * `sessionStatus` of its own.
       *
       * Absent means "this delivery path carries none", and the previous value
       * is kept rather than cleared. Passing `''` is not the same thing and is
       * never done: a caller that KNOWS the session is stopped passes `'idle'`,
       * the value the server publishes for one.
       *
       * Every caller in this build now passes a value — the poll from the route
       * payload, the push from `TerminalSnapshotEvent` (where the member is
       * *required*, so the emitter cannot omit it), the stop listener as an
       * explicit `'idle'`. The retention is kept for the one case the type
       * system does not reach: **an older server pushing to this bundle.** The
       * wire is parsed, not validated (`parseRealtimeEvent` casts), and the
       * version-drift banner only *nudges* a reload — it never auto-reloads,
       * "that would discard whatever the user is typing" — so a tab held open
       * across a downgrade keeps applying frames from a server that predates
       * the field. Assigning `data.sessionStatus ?? ''` there would blank the
       * verdict on every push and strobe the chat bubble through the whole
       * turn: exactly the #2238 defect, re-entered through the back door.
       */
      sessionStatus?: string;
      thinking?: boolean;
      isSelectionListActive?: boolean;
      isPagerActive?: boolean;
      isDismissablePanelActive?: boolean;
      isUnclassifiedActive?: boolean;
      /** Issue #3179. Absent (an older server, the stop listener) reads as null. */
      startingSince?: number | null;
      isPromptWaiting?: boolean;
      promptData?: LivePromptData | null;
      /**
       * Issue #2870, and on the push too since #2887. See
       * {@link carriesAnswerable}.
       */
      promptAnswerable?: boolean;
      /**
       * Issue #3397: `autoYes.lastEnterFallback` on the poll, the push's
       * `autoYesEnterFallback`. See {@link carriesEnterFallback}.
       */
      autoYesEnterFallback?: AutoYesEnterFallbackReading | null;
      /** Issue #3821. See {@link carriesDecision}. */
      autoYesDecision?: AutoYesDecisionPublished;
    },
    /**
     * Whether this delivery path carries `promptAnswerable`. The poll always
     * does (Issue #2870). The push does too since #2887, but only when the
     * server includes the key — `parseRealtimeEvent` does not validate the
     * wire, so a server predating #2887 still sends frames with no such key,
     * and the caller passes `'promptAnswerable' in snap` to tell the two apart.
     * When it does not, the last verdict is kept for the SAME window (same
     * fingerprint) and dropped for a different one, so a push never re-enables
     * Send the poll said was refused, nor carries that refusal over to a window
     * nobody judged.
     */
    carriesAnswerable = false,
    /**
     * Issue #3397: whether this delivery path carries the Enter record — the
     * poll always, the push when the server sends the key. Same rule as
     * {@link carriesAnswerable}: when it does not, the last reading is kept for
     * the same window and dropped for another.
     */
    carriesEnterFallback = false,
    /**
     * Issue #3821: whether this delivery path carries `autoYesDecision` — the
     * poll and the push both do when the server sends the key. Same rule as
     * {@link carriesAnswerable} when it does not; when it does, a decision
     * observed before the one applied to the same window is not applied
     * (`laterAutoYesDecision`: the poll and the push can arrive out of order).
     */
    carriesDecision = false,
    ): void => {
      // Issue #5036: whatever brought it, this is a screen that was read.
      lastReadAtRef.current = Date.now();
      appliedCountRef.current += 1;
      publishScreenUnreadable(null);

      const nextOutput = data.fullOutput ?? data.realtimeSnippet ?? '';
      const rawUnclassified = data.isUnclassifiedActive === true
        && data.isPromptWaiting !== true
        && data.isSelectionListActive !== true
        && data.isPagerActive !== true
        // Issue #2369: same exclusion as the three above — a frame somebody
        // COULD read is not an unclassified one, whatever else the payload says.
        && data.isDismissablePanelActive !== true;
      if (rawUnclassified) {
        unclassifiedCountRef.current += 1;
        unclassifiedSinceRef.current ??= Date.now();
      } else {
        unclassifiedCountRef.current = 0;
        unclassifiedSinceRef.current = null;
      }
      const confirmedUnclassified =
        unclassifiedCountRef.current >= UNCLASSIFIED_CONFIRMATION_COUNT
        && unclassifiedSinceRef.current !== null
        && Date.now() - unclassifiedSinceRef.current >= UNCLASSIFIED_CONFIRMATION_DELAY_MS;

      // Issue #1879: read straight off the frame, with no reference to any of the
      // flags above. The unsent-input bar this feeds is deliberately NOT gated on
      // detection state — the guards on `isUnclassifiedActive` /
      // `isSelectionListActive` exist to stop a STRAY Enter reaching a live input
      // line, and here the user is looking at the exact text they are about to
      // run. A dead session has no composer.
      const composerText = data.isRunning
        ? extractLiveComposerText(nextOutput, inFlightCliToolRef.current).text
        : '';

      // Issue #2592: same treatment, same reason — off the frame, on every
      // delivery path. A dead session has no mode: the pane that is left behind
      // still shows the last footer it drew, and reporting it would let the chip
      // outlive the agent it describes.
      const agentMode = data.isRunning
        ? detectAgentMode(inFlightCliToolRef.current, nextOutput)
        : AGENT_MODE_UNKNOWN;

      setTerminal(prev => {
        // Overwrite output if we have content or the session is still running.
        // Issue #842: also overwrite (i.e. clear) once the session has stopped,
        // so kill / natural-termination residue does not linger.
        const sessionStopped = data.isRunning === false;
        const writeOutput = !!nextOutput || !!data.isRunning || sessionStopped;
        return {
          ...prev,
          output: writeOutput ? nextOutput : prev.output,
          realtimeSnippet: data.realtimeSnippet ?? '',
          isRunning: data.isRunning ?? false,
          isThinking: data.thinking ?? false,
          sessionStatus: data.sessionStatus ?? prev.sessionStatus,
          isSelectionListActive: data.isSelectionListActive ?? false,
          isPagerActive: data.isPagerActive ?? false,
          isDismissablePanelActive: data.isDismissablePanelActive ?? false,
          isUnclassifiedActive: confirmedUnclassified,
          composerText,
          agentMode,
          startingSince: typeof data.startingSince === 'number' ? data.startingSince : null,
          attaching: false,
        };
      });

      if (data.isPromptWaiting && data.promptData) {
        setPrompt(prev => {
          const nextData = data.promptData ?? prev.data;
          const sameWindow = promptFingerprint(prev.data) !== null
            && promptFingerprint(prev.data) === promptFingerprint(nextData);
          return {
            ...prev,
            visible: true,
            data: nextData,
            messageId: prev.messageId ?? `prompt-${Date.now()}`,
            answerable: carriesAnswerable
              ? data.promptAnswerable
              : sameWindow ? prev.answerable : undefined,
            autoYesEnterSent: carriesEnterFallback
              ? isAutoYesEnterSentToCurrentPrompt(data.autoYesEnterFallback)
              : sameWindow ? prev.autoYesEnterSent : false,
            // Issue #3821: by `confirmation` when the delivery carries it; a
            // delivery that does not keeps it only for the same approval target
            // too — the same question and options may approve something else.
            autoYesDecision: carriesDecision
              ? laterAutoYesDecision(sameWindow ? prev.autoYesDecision : undefined, data.autoYesDecision)
              : sameWindow && sameApprovalTarget(prev.data, nextData) ? prev.autoYesDecision : undefined,
          };
        });
      } else if (!data.isPromptWaiting && promptVisibleRef.current) {
        setPrompt({ visible: false, data: null, messageId: null, answering: false });
      }
    },
    [publishScreenUnreadable],
  );

  const fetchCurrentOutput = useCallback(async (): Promise<void> => {
    const requestedCli = cliToolId;
    const requestedInstance = resolvedInstanceId;
    const requestId = ++requestIdRef.current;
    const appliedAtRequest = appliedCountRef.current;
    // Drop if the pane unmounted (Issue #2559), a newer request superseded us,
    // or the CLI / instance changed. One predicate for both exits.
    const isStale = (): boolean =>
      !mountedRef.current ||
      requestIdRef.current !== requestId ||
      inFlightCliToolRef.current !== requestedCli ||
      inFlightInstanceRef.current !== requestedInstance;
    try {
      // Issue #4345 1c: the pane's own poll (PC split, phone) — its 401 reaches the gateway under the
      // page's registration, numbered in that registration's order (not `requestId`), before the
      // non-2xx return.
      const response = await fetchForHandoffPage(
        handoffOwner,
        `/api/worktrees/${worktreeId}/current-output?cliTool=${requestedCli}&instance=${encodeURIComponent(requestedInstance)}`,
      );
      answeredRequestIdRef.current = Math.max(answeredRequestIdRef.current, requestId);
      if (!response.ok) {
        // Issue #5036: tmux could not be asked. Mark the screen held; change
        // nothing else. NOT `isStale`: tmux is given 5 seconds and a running
        // pane asks every 2, so this 503 is nearly always behind a later request
        // that has not been answered yet, and dropping it would never mark.
        // It is dropped once something newer has been heard — a later answer, a
        // screen from any path, or a change of target.
        if (response.status === 503 && (await failureCodeOf(response)) === SESSION_STATE_UNREADABLE_CODE) {
          if (
            mountedRef.current &&
            answeredRequestIdRef.current === requestId &&
            appliedCountRef.current === appliedAtRequest &&
            inFlightCliToolRef.current === requestedCli &&
            inFlightInstanceRef.current === requestedInstance
          ) {
            publishScreenUnreadable(screenUnreadableRef.current ?? { lastReadAt: lastReadAtRef.current });
          }
          return;
        }
        // Issue #3334: the one refusal that will not go away on the next poll.
        // The route answers 409 for a same-named session another CommandMate
        // server created (#2865) and shows none of it; returning here left the
        // pane on "Attaching…" for good. It is reported as not running, which
        // is what the worktree routes and the sidebar already say about it.
        if (response.status === 409 && (await isForeignSessionResponse(response)) && !isStale()) {
          applySnapshot({ isRunning: false, sessionStatus: 'idle' });
        }
        return;
      }
      const data: CurrentOutputResponse = await response.json();
      if (isStale()) return;
      if (data.cliToolId && data.cliToolId !== requestedCli) {
        return;
      }

      // Issue #3397: the Enter record rides on `autoYes`; the shared applier
      // reads it under the push's name.
      applySnapshot(
        { ...data, autoYesEnterFallback: data.autoYes?.lastEnterFallback },
        true,
        true,
        // Issue #3821: a server older than the field sends no such key.
        'autoYesDecision' in data,
      );
      // Issue #2042: only the poll carries these — the WebSocket push has no
      // `structuredEvents` — so they are applied here rather than in the shared
      // `applySnapshot`. The signature guard keeps the object identity stable
      // across the polls (most of them) that repeat the same numbers.
      const nextAgentSession: AgentSessionSnapshot = {
        session: data.structuredEvents?.session ?? null,
        context: data.structuredEvents?.sessionContext ?? null,
        // Issue #2043, carried on the same poll and for the same reason.
        diff: data.structuredEvents?.sessionDiff ?? null,
      };
      setAgentSession(prev =>
        agentSessionSignature(prev) === agentSessionSignature(nextAgentSession)
          ? prev
          : nextAgentSession
      );
    } catch (err) {
      if (isStale()) return;
      // Network errors are swallowed; next interval will retry.
      console.error('[useTerminalPanePolling] fetch error:', err);
    }
  }, [worktreeId, cliToolId, resolvedInstanceId, applySnapshot, handoffOwner, publishScreenUnreadable]);

  // When (worktreeId, cliToolId) changes, treat it like a fresh attach.
  // We reset attaching=true and clear stale output/prompt so the new CLI starts
  // from a blank state.
  const compositeKey = `${worktreeId}::${cliToolId}::${resolvedInstanceId}`;
  const prevCompositeKeyRef = useRef(compositeKey);
  useEffect(() => {
    if (prevCompositeKeyRef.current === compositeKey) return;
    prevCompositeKeyRef.current = compositeKey;
    // Bump the requestId so any in-flight prior-CLI promise is dropped.
    requestIdRef.current += 1;
    // Issue #5036: the mark and the time were the previous target's, and so is
    // every request up to here.
    answeredRequestIdRef.current = requestIdRef.current;
    lastReadAtRef.current = null;
    publishScreenUnreadable(null);
    // Issue #1120: reset the push version guard so the new session's snapshots
    // (which restart their own version counter) are not rejected as stale.
    lastSnapshotVersionRef.current = 0;
    unclassifiedCountRef.current = 0;
    unclassifiedSinceRef.current = null;
    setPushHealthy(false);
    if (pushStaleTimerRef.current !== null) {
      clearTimeout(pushStaleTimerRef.current);
      pushStaleTimerRef.current = null;
    }
    setTerminal(prev => ({
      ...prev,
      output: '',
      realtimeSnippet: '',
      isRunning: false,
      isThinking: false,
      // Issue #2592: cleared for the same reason the output above is. A
      // different (worktree, tool, instance) is a different agent, and the
      // previous one's mode chip must not sit over the new pane while its first
      // frame is in flight — different tools do not even share a mode vocabulary.
      // Issue #3304: the list of what goes back is shared with the worktree
      // screen's controller, which resets on the same change.
      ...PANE_GATE_NOTHING_ARRIVED,
      composerText: '',
      attaching: true,
    }));
    setPrompt({ visible: false, data: null, messageId: null, answering: false });
    // Issue #2042: a different (worktree, tool, instance) is a different
    // conversation. Cleared rather than left to be overwritten so the new pane
    // never shows the previous instance's cost while its first poll is in
    // flight — the same reason the terminal output above is blanked.
    setAgentSession(EMPTY_AGENT_SESSION);
  }, [compositeKey, publishScreenUnreadable]);

  // Issue #1120: subscribe to the worktree room so terminal snapshots stream in.
  useEffect(() => {
    if (!enabled) return;
    subscribe(worktreeId);
    return () => unsubscribe(worktreeId);
  }, [enabled, worktreeId, subscribe, unsubscribe]);

  // Issue #1120: a fresh connection resets the push version guard so snapshots
  // are accepted after a server restart (which restarts server-side counters).
  useEffect(() => {
    lastSnapshotVersionRef.current = 0;
    setPushHealthy(false);
    if (pushStaleTimerRef.current !== null) {
      clearTimeout(pushStaleTimerRef.current);
      pushStaleTimerRef.current = null;
    }
  }, [connected]);

  useEffect(() => () => {
    if (pushStaleTimerRef.current !== null) {
      clearTimeout(pushStaleTimerRef.current);
    }
  }, []);

  // Issue #1120: apply pushed terminal snapshots for this exact pane.
  useEffect(() => {
    if (!enabled) return;
    return addListener((event: RealtimeEvent) => {
      if (event.type !== 'terminal_snapshot') return;
      const snap = event as TerminalSnapshotEvent;
      if (
        snap.worktreeId !== worktreeId ||
        snap.cliToolId !== inFlightCliToolRef.current ||
        snap.instanceId !== inFlightInstanceRef.current
      ) {
        return;
      }
      // Version guard: drop out-of-order / stale deliveries.
      if (snap.version <= lastSnapshotVersionRef.current) return;
      lastSnapshotVersionRef.current = snap.version;
      markPushHealthy();

      const realtimeSnippet = buildRealtimeSnippet(snap.output);
      applySnapshot({
        fullOutput: snap.output,
        realtimeSnippet,
        isRunning: snap.isRunning,
        // Issue #2240: the push's own verdict, no longer the last poll's.
        sessionStatus: snap.sessionStatus,
        thinking: snap.thinking,
        isSelectionListActive: snap.isSelectionListActive,
        isPagerActive: snap.isPagerActive,
        isDismissablePanelActive: snap.isDismissablePanelActive,
        isUnclassifiedActive: snap.isUnclassifiedActive,
        startingSince: snap.startingSince,
        isPromptWaiting: snap.isPromptWaiting,
        promptData: snap.promptData ?? null,
        promptAnswerable: snap.promptAnswerable,
        autoYesEnterFallback: snap.autoYesEnterFallback,
        autoYesDecision: snap.autoYesDecision,
      // Issue #2887: a server that predates the field sends no such key at all
      // (not even `undefined` — `parseRealtimeEvent` unwraps parsed JSON, which
      // has no way to express a key with no value), so `in` is what tells "this
      // push judged the prompt" apart from "this push says nothing about it".
      // Issue #3397: the Enter record, by the same test.
      // Issue #3821: the decision, by the same test.
      }, 'promptAnswerable' in snap, 'autoYesEnterFallback' in snap, 'autoYesDecision' in snap);
    });
  }, [enabled, worktreeId, addListener, applySnapshot, markPushHealthy]);

  // Issue #1171: apply a matching scoped session-stop event immediately so a
  // targeted kill flips THIS pane to the terminated placeholder (#842) without
  // waiting for the throttled HTTP fallback poll (up to 15s while a WS push is
  // healthy). Matching rules: worktreeId exact; when the event carries an
  // `instance` it must equal this pane's resolved instance; when it carries a
  // `cliTool` it must equal this pane's cliTool. An unscoped kill-all
  // (instance == null && cliTool == null) applies to every pane. Scoped events
  // for another split are ignored, so a sibling's kill never blanks this pane.
  useEffect(() => {
    if (!enabled) return;
    return addListener((event: RealtimeEvent) => {
      if (event.type !== 'session_status_changed') return;
      const evt = event as SessionStatusEvent;
      if (evt.worktreeId !== worktreeId) return;
      if (evt.isRunning !== false) return;
      if (evt.instance != null && evt.instance !== inFlightInstanceRef.current) return;
      if (evt.cliTool != null && evt.cliTool !== inFlightCliToolRef.current) return;
      // Reset the push version guard so a subsequent restart's snapshots (which
      // restart their own version counter) are not rejected as stale.
      lastSnapshotVersionRef.current = 0;
      applySnapshot({
        fullOutput: '',
        realtimeSnippet: '',
        isRunning: false,
        // Issue #2238: explicit, not omitted. This event IS the knowledge that
        // the session stopped, and `buildCurrentOutput` publishes exactly this
        // pair (`'idle'` / `'session_not_running'`) for a stopped session — so
        // leaving the last polled `'running'` in place would keep the chat
        // surface claiming a turn that a kill just ended.
        sessionStatus: 'idle',
        thinking: false,
        isSelectionListActive: false,
        isPagerActive: false,
        isDismissablePanelActive: false,
        isUnclassifiedActive: false,
        isPromptWaiting: false,
        promptData: null,
      });
    });
  }, [enabled, worktreeId, addListener, applySnapshot]);

  // Initial + interval polling. Pauses when hidden, resumes on visible.
  // Cadence comes from the pane's profile (Issue #2511): for the worktree
  // screen's default that is isRunning (active=2s, idle=5s), throttled to a slow
  // fallback while a WS push connection is up and healthy (Issue #1120).
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const startInterval = (ms: number) => {
      return setInterval(() => {
        if (document.visibilityState === 'hidden') return;
        void fetchCurrentOutput();
      }, ms);
    };

    const interactionActive = prompt.visible
      || terminal.isSelectionListActive
      || terminal.isPagerActive
      // Issue #2369: a dismiss-only panel is a human staring at a screen, so it
      // earns the fast cadence the other three do — the Esc card has to vanish
      // promptly once they press the key.
      || terminal.isDismissablePanelActive
      || terminal.isUnclassifiedActive;
    // Issue #2511: the rule itself moved to `selectPanePollIntervalMs` so the
    // tile grid can pick a different profile. Under the default profile it
    // computes exactly what the expression here used to.
    const intervalMs = selectPanePollIntervalMs(cadence, {
      connected,
      pushHealthy,
      interactionActive,
      sessionAlive: terminal.isRunning,
      generating: isGeneratingStatus(terminal.sessionStatus),
    });
    let intervalId: ReturnType<typeof setInterval> | null = startInterval(intervalMs);

    // Kick once immediately if the page is visible.
    if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
      void fetchCurrentOutput();
    }

    const onVisibility = () => {
      if (document.visibilityState === 'visible' && !cancelled) {
        void fetchCurrentOutput();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelled = true;
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // We re-create the interval when:
    //   - enabled toggles
    //   - the cadence-driving isRunning flips
    //   - the WS connection state flips (Issue #1120)
    //   - fetchCurrentOutput identity changes (cliToolId / worktreeId)
  }, [
    enabled,
    cadence,
    connected,
    pushHealthy,
    terminal.isRunning,
    // Issue #2511: a tile's cadence turns on the generating verdict, so the
    // interval has to be re-created when that verdict moves. The detail profile
    // ignores it, and re-creating an interval at the same length is a no-op for
    // it beyond one skipped tick.
    terminal.sessionStatus,
    terminal.isSelectionListActive,
    terminal.isPagerActive,
    terminal.isDismissablePanelActive,
    terminal.isUnclassifiedActive,
    prompt.visible,
    fetchCurrentOutput,
  ]);

  const setAutoScroll = useCallback((next: boolean) => {
    setTerminal(prev => (prev.autoScroll === next ? prev : { ...prev, autoScroll: next }));
  }, []);

  const setPromptAnswering = useCallback((answering: boolean) => {
    setPrompt(prev => ({ ...prev, answering }));
  }, []);

  const clearPrompt = useCallback(() => {
    setPrompt({ visible: false, data: null, messageId: null, answering: false });
  }, []);

  const refresh = useCallback(() => fetchCurrentOutput(), [fetchCurrentOutput]);

  return {
    terminal,
    prompt,
    screenUnreadable,
    agentSession,
    setAutoScroll,
    setPromptAnswering,
    clearPrompt,
    refresh,
  };
}
