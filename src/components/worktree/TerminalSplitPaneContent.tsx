/**
 * TerminalSplitPaneContent (Issue #728, R3-005)
 *
 * Smart wrapper around `TerminalSplitPane`. Owns per-(worktreeId, cliToolId)
 * polling via `useTerminalPanePolling` and renders the full footer:
 *   - AutoYesToggle (Issue #740; per-split, keyed by this split's cliToolId so
 *     each CLI toggles auto-yes independently)
 *   - SelectionListKeys (when CLI is in selection-list state, e.g. OpenCode:
 *     the arrow pad plus whatever that frame offers, Issue #3305)
 *   - OpencodeQuickKeys (opencode only, Issue #2046; collapsible since #2131)
 *   - PromptPanel (when /current-output reports isPromptWaiting)
 *   - MessageInput (always; carries draft persistence per splitIndex)
 *
 * Issue #2193: the pane's OUTPUT half is switchable. `surfaceMode === 'chat'`
 * puts the split's own `HistoryPane` where `TerminalDisplay` would be.
 * Everything below the output — nav / hatch / prompt / quick keys / composer /
 * Auto-Yes — is identical in both modes, which is why a send, a prompt answer
 * and an interrupt all keep working from the chat surface.
 *
 * Issue #2446: both modes now compose the SAME row —
 * `[History column | PaneResizer | output]`. #2193 dropped the column in chat
 * mode on the reading that it would be the same transcript twice; #2232 ended
 * that (the two surfaces render different things — History clamps a reply to
 * 100 characters, chat shows it whole), and #2445 takes past sessions out of
 * the chat surface entirely, which would otherwise leave chat mode with nowhere
 * to read them. Visibility and width come from the one `useHistoryPaneState`
 * below, so switching modes never makes the column appear or disappear.
 *
 * Issue #2254 made TWO of those footer members mode-dependent, and only two:
 * `NavigationButtons` and `TerminalEscapeHatch` drive the TUI FRAME rather than
 * the composer, and the chat surface now draws its own copy of each inside the
 * dialog card, directly under the frame it acts on. So `showNav` /
 * `showEscapeHatch` are false in chat mode. The composer, Auto-Yes, the
 * quick-key strip and `PromptPanel` are unchanged — `PromptPanel` most
 * deliberately, because it answers the one wait the chat surface draws nothing
 * for (see `resolveBlockedReason`).
 *
 * Issue #2261: the pane also carries the temporary "maximize this split"
 * toggle. The state itself lives in `useTerminalSplits` (container-owned); what
 * is here is the `Mod+Shift+Enter` listener, which resolves split ownership
 * through `[data-split-index]` exactly as the #2193 chord below does.
 *
 * Issue #2194: that chat body is now `ChatSurface` rather than a bare
 * `HistoryPane` — same transcript, plus the live region (a banner for frames the
 * composer cannot drive, and since #2254 the dialog card under it) and
 * follow-the-tail. The #1121 pending bubble it shows on send is the existing
 * `usePendingMessages` merge below; nothing new sends from here.
 *
 * This is the consumer that translates polled split state into UI on PC.
 * Mobile renders its own footer near the bottom of the screen and (since
 * Issue #736) drives the terminal display through the same
 * `useTerminalPanePolling` hook via `MobileTerminalTab`.
 *
 * Design note (per R3-005 / Issue #736):
 *   Neither PC nor mobile read a terminal reducer slice anymore — the slice
 *   was removed in #736 and both layouts now source terminal output from
 *   `useTerminalPanePolling`.
 */

'use client';

import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, X } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import type { AgentInstance, CLIToolType } from '@/lib/cli-tools/types';
import { isAnswerablePromptData } from '@/types/models';
import { TerminalSplitPane } from '@/components/worktree/TerminalSplitPane';
import type { AgentSessionSnapshot } from '@/types/agent-session';
import { TerminalDisplay } from '@/components/worktree/TerminalDisplay';
import { getTerminalDisplayCompaction } from '@/config/terminal-display-compaction';
import { shouldDisableAutoFollow } from '@/config/terminal-surface-spec';
import { SelectionListKeys } from '@/components/worktree/SelectionListKeys';
import { isPlanReviewUp, readSelectionListFrame } from '@/lib/session/selection-list-ops';
import { TerminalEscapeHatch } from '@/components/worktree/TerminalEscapeHatch';
import { OpencodeQuickKeys } from '@/components/worktree/OpencodeQuickKeys';
import { AgentModeControl } from '@/components/worktree/AgentModeControl';
import {
  UnsentComposerBar,
  UnsentComposerClearNotice,
  hasUnsentComposerText,
} from '@/components/worktree/UnsentComposerBar';
import { clearTargetKey, useClearNotice } from '@/components/worktree/clear-notice';
import { DirectInputBar } from '@/components/worktree/DirectInputBar';
import {
  OpencodeSidebarNotice,
  hasOpenCodeSidebarObstruction,
} from '@/components/worktree/OpencodeSidebarNotice';
import { PromptPanel } from '@/components/worktree/PromptPanel';
import { useTerminalSplitHidden } from './TerminalSplitHiddenContext';
import { usePromptStuckCounter } from '@/hooks/usePromptStuckCounter';
import { MessageInput } from '@/components/worktree/MessageInput';
import { OpencodeTurnDiffPanel } from '@/components/worktree/OpencodeTurnDiffPanel';
import { HistoryPane, splitHistorySlotId } from '@/components/worktree/HistoryPane';
import { ChatSurface, isChatCardSelectionListOpen } from '@/components/worktree/ChatSurface';
import { useChatSurfaceLiveState } from '@/hooks/useChatSurfaceLiveState';
import { PaneResizer } from '@/components/worktree/PaneResizer';
import { AutoYesToggle, type AutoYesInstanceState } from '@/components/worktree/AutoYesToggle';
import type { AutoYesNotAnsweringReason } from '@/types/auto-yes';
import type { AutoYesAnswerMode } from '@/types/auto-yes-answer-mode';
import { useTerminalPanePolling } from '@/hooks/useTerminalPanePolling';
import { useSplitMessages } from '@/hooks/useSplitMessages';
import { useOptimisticPaneMessages, useDiscardPending } from '@/hooks/useOptimisticPaneMessages';
import { getSplitDraftKey } from '@/lib/drafts/message-draft';
import { useHistoryPaneState } from '@/hooks/useHistoryPaneState';
import { useComposerMaxHeight } from '@/hooks/useComposerHeight';
import {
  COMPOSER_PANE_BODY_MIN_HEIGHT_PX,
  composerHeightScopeForSplit,
} from '@/config/composer-height';
import {
  shouldShowEscapeHatch,
  shouldShowNav,
  shouldShowPromptPanel,
} from '@/components/worktree/terminal-split-pane-content/pane-gates';
import { buildComposerTarget } from '@/components/worktree/terminal-split-pane-content/composer-target';
import { buildDecisionRespondBody, buildPromptResponseBody } from '@/lib/prompt-response-body-builder';
import { newSendOperationKey } from '@/types/send-operation-key';
import {
  promptResponseNotice,
  noReplyPromptResponse,
  readPromptResponseReply,
  type PromptResponseOutcome,
} from '@/lib/prompt-response-outcome';
import { withToolDecisionLabels } from '@/components/worktree/prompt-decision-id';
import { derivePromptView } from '@/lib/session/prompt-view';
import { getCliToolDisplayName, getInstanceLabel } from '@/lib/cli-tools/types';
import type {
  TerminalSplitPaneCoreProps,
  SplitAutoYesProps,
  HistoryPaneProps,
  SessionKillTarget,
} from '@/types/terminal-split-pane';
import { getSplitSurfaceModeStorageKey } from '@/config/surface-mode-config';
import { useSurfaceMode } from '@/hooks/useSurfaceMode';
import { buildPaneSessionLabels } from '@/components/worktree/pane-session-labels';
import { Tooltip } from '@/components/common/Tooltip';
import { SplitRoleStatus } from '@/components/roles/SplitRoleStatus';
import { SessionStartingNotice } from '@/components/worktree/SessionStartingNotice';
import { KeepTailInView, TerminalUnreadableNotice } from '@/components/worktree/TerminalUnreadableNotice';
import { PaneReadRetryNotice, readRetryKind } from '@/components/worktree/PaneReadRetryNotice';
import { useHandoffPageOwner } from '@/hooks/useHandoffPageOwner';
import {
  beginHandoffPageOperation,
  fetchForHandoffPage,
  handoffPageOperationOptions,
  isHandoffPageOperationRefused,
} from '@/lib/handoff/page-owner';
import {
  sessionStartingScopeKey,
  useSessionStartingGate,
} from '@/hooks/useSessionStartingGate';

/**
 * Composer-row width at or above which the direct-input toggle prints its
 * label beside its icon (Issue #2797).
 *
 * The container is `MessageInput`'s input row (`@container`), as for #2597's
 * `AGENT_MODE_NOTATION_MIN_CONTAINER_PX`, so the answer follows the pane. The
 * classes on the toggle MUST spell the same value as literals — the label's
 * `inline` and the button's `px-2`, both under the 520px container variant:
 * Tailwind scans source text. (Not written out in full here, because a class
 * spelled in a comment is a class Tailwind generates, and that would hide an
 * interpolated one from `tests/e2e/composer-two-row-2598.spec.ts`.)
 *
 * The label has to fit beside the widest toolbar content without taking any of
 * it: codex's mode control with its caution, 323px of start group, needs 463px
 * of row once the labelled toggle (96px) and the interrupt button are beside
 * it. 520 leaves a margin for copy that runs longer, and still labels the
 * one-split pane (910px of row). Below it — the two-split pane, the 2x2 grid
 * and every three-split pane — the toggle is its icon (24px), named by
 * `aria-label` and `title`. See the footer's `directInputSlot` for the
 * measurements.
 */
export const DIRECT_INPUT_LABEL_MIN_CONTAINER_PX = 520;

/**
 * Issue #756: props are grouped into domain types. `TerminalSplitPaneContent`
 * keeps the split identity/status (via `TerminalSplitPaneCoreProps`) plus a few
 * direct wiring props, and nests Auto-Yes (`autoYes`) and the embedded
 * HistoryPane (`history`) under their own domain objects. This drops the direct
 * prop count to 13 (<= 15) with no behavior change.
 */
/**
 * Is this a CHECKBOX question? (Issue #2755)
 *
 * The one prompt shape Auto-Yes is measured never to answer: a number ticks a
 * box and the confirm is a separate row, so `resolveBaseAnswer` returns null
 * for it rather than send half an answer. That makes it the one shape whose
 * answer UI must stay visible while Auto-Yes is ON — hiding it left a live
 * question that could be answered neither automatically nor by hand.
 *
 * Restated per surface rather than shared, like {@link optionTakesTypedText}
 * next door: these are 'use client' modules and suites mock them apart.
 */
function splitOwnsKeyEvent(event: KeyboardEvent, splitIndex: number): boolean {
  const target = event.target instanceof Element ? event.target : null;
  const owner = target?.closest('[data-split-index]');
  if (owner) {
    if (Number(owner.getAttribute('data-split-index')) !== splitIndex) return false;
  } else {
    if (splitIndex !== 0) return false;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return false;
  }
  return true;
}

export interface TerminalSplitPaneContentProps extends TerminalSplitPaneCoreProps {
  /** Issue #869: instances selectable for this split (excludes other-split instances; includes own). */
  availableInstances: AgentInstance[];
  /** Issue #869: called when the instance selector picks a different instance. */
  onInstanceChange: (instanceId: string) => void;
  onFocus: () => void;
  /** Set to true to suppress polling (e.g. component is currently hidden). */
  disabled?: boolean;
  /** Pending insert text targeted at this split (per-split Map lookup). */
  pendingInsertText?: string | null;
  /** Called by MessageInput when it consumes the pendingInsertText. */
  onInsertConsumed?: () => void;
  /**
   * Called after a message is successfully sent so the parent can also
   * refresh the (active-instance-scoped) message history.
   */
  onMessageSent?: (cliToolId: CLIToolType) => void;
  /** AutoYes domain group (Issue #756). 'onToggle' required; rest optional. */
  autoYes: SplitAutoYesProps;
  /**
   * Issue #3723: Auto-Yes is armed but the contract running on this split's
   * instance says `autoYes.mode: off`. A sibling of `autoYes` rather than a
   * member: `SplitAutoYesProps` lives in `src/types/terminal-split-pane.ts`.
   */
  autoYesBlockedByContract?: boolean;
  /**
   * Issue #3823: why this split's enabled Auto-Yes answers nothing, as the
   * server judged it. A sibling of `autoYes` for the same reason as
   * `autoYesBlockedByContract`.
   */
  autoYesNotAnswering?: AutoYesNotAnsweringReason;
  /**
   * Issue #3730: Auto-Yes is OFF on this split's instance because the last
   * server restart released its grant. A sibling of `autoYes` for the same
   * reason as `autoYesBlockedByContract`.
   */
  autoYesReleasedByRestart?: boolean;
  /**
   * Issue #3863: the answer mode of this split's enabled Auto-Yes grant;
   * undefined when off or unknown (an older server). A sibling of `autoYes`
   * for the same reason as `autoYesBlockedByContract`.
   */
  autoYesAnswerMode?: AutoYesAnswerMode;
  /**
   * Issue #4481: the Auto-Yes state of every instance of the worktree, handed
   * to the toggle as `instanceAutoYes` (the pane switches its instance in
   * place). A sibling of `autoYes` for the same reason as
   * `autoYesBlockedByContract`. Optional: omitted, the toggle sees only this
   * pane's instance.
   */
  autoYesInstances?: Readonly<Record<string, AutoYesInstanceState>>;
  /** History domain group (Issue #756). Optional; pre-#744 callers omit it. */
  history?: HistoryPaneProps;
  /**
   * Issue #786 / #869: drag-drop. Threaded straight through to
   * `TerminalSplitPane`. Optional (backward compat / D-4) — drag-drop is inert
   * when omitted. The hover ring state stays inside `TerminalSplitPane`
   * (child-local) so this pass-through does not introduce a new re-render
   * source here (D-3). The payload is now an agent `instanceId`.
   */
  onDropInstance?: (instanceId: string) => void;
  /** Issue #786 / #869 (D-2): published instanceId being dragged, for the dragOver ring. */
  draggedInstanceId?: string | null;
  /**
   * Issue #1171: request ending THIS split's session. The split builds its own
   * {@link SessionKillTarget} snapshot (its cliToolId / resolved instanceId /
   * alias-first label) and hands it up so the confirm dialog terminates exactly
   * the session this split shows — never the globally-active one. Optional; when
   * omitted the End (×) button is not rendered (backward compatible).
   */
  onRequestSessionEnd?: (target: SessionKillTarget) => void;
  /**
   * Issue #1783: this split's agent model, passed straight to
   * `TerminalSplitPane`. Declared here rather than in
   * `TerminalSplitPaneCoreProps` so the shared core type keeps its pre-#1783
   * shape; the parent resolves it from
   * `worktree.sessionStatusByInstance[instanceId].model`. Optional — omitting it
   * renders no model, which is the correct display for a tool that reports none.
   */
  agentModel?: string | null;
  /**
   * Issue #2775: `cliStatus` is a `ready` that no rule actually read — the
   * server flagged the frame unclassified. Passed straight to
   * `TerminalSplitPane`, which draws the "cannot tell" ring for it. Declared
   * here rather than in `TerminalSplitPaneCoreProps` for the reason
   * {@link agentModel} gives; omitting it renders exactly what it did before.
   * Issue #2810: also keeps the composer's "Queued (session busy)" toast off.
   */
  cliStatusUnclassified?: boolean;
  /**
   * Issue #5027: when `cliStatus` was last confirmed (epoch ms) while tmux does
   * not answer. Passed straight to `TerminalSplitPane`; undefined for a status
   * that was just read.
   */
  cliStatusHeldSince?: number;
  /**
   * Issue #2042: published when this split's agent changes what it says about
   * its own session (persona / cost / context), so the surfaces above — the
   * desktop header's instance pills — can show it too.
   *
   * The pane's own `current-output` poll is the only path this data takes to the
   * browser, so a header pill for an instance with no open split has nothing to
   * show; that is why this is handed up rather than fetched again. Called only
   * when a rendered value actually changed (`useTerminalPanePolling` holds the
   * identity stable otherwise), so a parent may keep it in state without
   * re-rendering every split twice a second.
   */
  onAgentSessionChange?: (instanceId: string, snapshot: AgentSessionSnapshot) => void;
  /**
   * Issue #2261: whether this split is the one currently filling the terminal
   * row. Passed straight through to `TerminalSplitPane` for the toggle's
   * pressed state; the container owns the state and the layout.
   */
  isMaximized?: boolean;
  /**
   * Issue #2261: maximize this split / restore the split layout. Optional —
   * omitting it hides the title-bar toggle AND makes the keyboard chord inert
   * here, so a pre-#2261 caller keeps the composer's Shift+Enter untouched.
   */
  onToggleMaximize?: () => void;
  /** Issue #3612: a lone split cannot be maximized (entries disabled, chord inert). */
  maximizeDisabled?: boolean;
  /**
   * Issue #3514: frame this split as the selected one. Passed straight through
   * to `TerminalSplitPane`; the container decides (focused, and >1 split).
   */
  showFocusFrame?: boolean;
  /**
   * Issue #3514: the branch this split's composer sends into, for the
   * "To: <agent> · <branch>" line above the input. Omitted (or empty) shows
   * the agent alone.
   */
  branchName?: string | null;
}

export const TerminalSplitPaneContent = memo(function TerminalSplitPaneContent({
  worktreeId,
  splitIndex,
  cliToolId,
  instanceId,
  instance,
  availableInstances,
  onInstanceChange,
  onFocus,
  disabled = false,
  pendingInsertText,
  onInsertConsumed,
  onMessageSent,
  cliStatus = 'idle',
  cliStatusUnclassified = false,
  cliStatusHeldSince,
  autoYes,
  autoYesBlockedByContract = false,
  autoYesNotAnswering,
  autoYesReleasedByRestart = false,
  autoYesAnswerMode,
  autoYesInstances,
  history,
  onDropInstance,
  draggedInstanceId,
  onRequestSessionEnd,
  agentModel,
  onAgentSessionChange,
  isMaximized = false,
  onToggleMaximize,
  maximizeDisabled = false,
  showFocusFrame = false,
  branchName,
}: TerminalSplitPaneContentProps) {
  // Issue #869: resolve the instance id this split targets. Defaults to the
  // primary instance (`=== cliToolId`) so pre-#869 single-instance behavior —
  // and every primary-instance request — stays byte-for-byte identical.
  const resolvedInstanceId = instanceId ?? cliToolId;
  // Issue #756: re-derive the legacy local names from the new domain groups so
  // the entire component body below stays byte-for-byte unchanged (all
  // useMemo/useCallback deps and JSX identical). Defaults match the previous
  // per-prop defaults.
  const autoYesEnabled = autoYes.enabled ?? false;
  const autoYesExpiresAt = autoYes.expiresAt ?? null;
  const lastAutoResponse = autoYes.lastAutoResponse ?? null;
  const onAutoYesToggle = autoYes.onToggle;
  const showArchived = history?.showArchived ?? false;
  const onShowArchivedChange = history?.onShowArchivedChange;
  const historyDisplayLimit = history?.historyDisplayLimit;
  const onHistoryDisplayLimitChange = history?.onHistoryDisplayLimitChange;
  const historyUserOnly = history?.historyUserOnly ?? false;
  const onHistoryUserOnlyChange = history?.onHistoryUserOnlyChange;
  const onHistoryInsertToMessage = history?.onInsertToMessage;
  const onFilePathClick = history?.onFilePathClick;
  const showToast = history?.showToast;

  const t = useTranslations('worktree');
  const locale = useLocale();

  // Issue #2598: the composer's height handle is bounded by what this pane's
  // body can give up and stay at its floor. Elements in state (callback refs)
  // so the measuring hook re-subscribes when either mounts.
  const [paneBodyEl, setPaneBodyEl] = useState<HTMLDivElement | null>(null);
  const [footerEl, setFooterEl] = useState<HTMLDivElement | null>(null);
  const composerMaxHeight = useComposerMaxHeight(
    paneBodyEl,
    footerEl,
    COMPOSER_PANE_BODY_MIN_HEIGHT_PX,
  );
  const composerHeightScope = useMemo(() => composerHeightScopeForSplit(splitIndex), [splitIndex]);

  // Issue #2193: this split's output surface. Per split, not per worktree —
  // watching one agent's transcript while the other's TUI is on screen is the
  // whole point of a split.
  const surfaceStorageKey = useMemo(
    () => getSplitSurfaceModeStorageKey(worktreeId, splitIndex),
    [worktreeId, splitIndex],
  );
  const { surfaceMode, handleSurfaceModeChange } = useSurfaceMode(surfaceStorageKey);

  // Read by the keydown listener so the listener itself never has to be torn
  // down and rebuilt on a mode change.
  const surfaceModeRef = useRef(surfaceMode);
  surfaceModeRef.current = surfaceMode;

  // Issue #2193: Mod+Shift+M toggles the surface, registered in
  // `src/config/keyboard-shortcuts.ts` so the `?` overlay lists it.
  //
  // Every split listens, and the one that owns the focused element answers —
  // resolved from the DOM (`[data-split-index]`, on the pane root since #786)
  // rather than from a "which split is active" prop, because the composer and
  // the terminal both live inside the pane and either may hold focus.
  //
  // With focus outside every split, the FIRST split answers, but only when the
  // user is not typing somewhere else: `MarkdownEditor` binds a bare Ctrl+M
  // (Issue #1518) without checking Shift, so on Windows / Linux the same chord
  // reaches its textarea. That guard is what keeps the two from both firing.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!event.shiftKey || event.altKey) return;
      if (!event.metaKey && !event.ctrlKey) return;
      if (event.key.toLowerCase() !== 'm') return;

      if (!splitOwnsKeyEvent(event, splitIndex)) return;

      event.preventDefault();
      handleSurfaceModeChange(surfaceModeRef.current === 'chat' ? 'terminal' : 'chat');
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [splitIndex, handleSurfaceModeChange]);

  // Read by the maximize listener below for the same reason `surfaceModeRef`
  // exists: the listener must not be torn down and rebuilt when the parent hands
  // down a fresh callback identity on every container render.
  const onToggleMaximizeRef = useRef(onToggleMaximize);
  onToggleMaximizeRef.current = onToggleMaximize;
  const maximizeDisabledRef = useRef(maximizeDisabled);
  maximizeDisabledRef.current = maximizeDisabled;

  // Issue #2261: Mod+Shift+Enter maximizes / restores this split.
  //
  // Ownership is resolved exactly the way #2193 resolves it — the split that
  // contains the focused element answers, found through `[data-split-index]` on
  // the pane root — so the two chords cannot disagree about which split the user
  // means. With focus outside every split the FIRST split answers, and only when
  // the user is not typing in some other text field.
  //
  // `preventDefault` matters here in a way it does not for Mod+Shift+M:
  // `MessageInput` treats Shift+Enter as "insert a newline" and does NOT
  // preventDefault it, so without this the composer would gain a blank line
  // every time the split was maximized from the keyboard. It runs only once the
  // chord is confirmed to belong to this split AND a handler is actually wired,
  // so a pre-#2261 caller's Shift+Enter is untouched.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!event.shiftKey || event.altKey) return;
      if (!event.metaKey && !event.ctrlKey) return;
      if (event.key !== 'Enter') return;

      if (!splitOwnsKeyEvent(event, splitIndex)) return;

      const toggle = onToggleMaximizeRef.current;
      if (!toggle) return;
      // Issue #3612: nothing to maximize -> leave the key to the composer.
      if (maximizeDisabledRef.current) return;
      event.preventDefault();
      toggle();
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [splitIndex]);

  const {
    terminal,
    prompt,
    screenUnreadable,
    readFailing: screenReadFailing,
    agentSession,
    setAutoScroll,
    setPromptAnswering,
    clearPrompt,
    refresh,
  } = useTerminalPanePolling({
    worktreeId,
    cliToolId,
    instanceId: resolvedInstanceId,
    enabled: !disabled,
  });

  // Issue #5023: a screen that keeps failing to load no longer says it is
  // attaching. Only what is handed to the parts: the chat surface keeps reading
  // `terminal.attaching`, or it would call the session ended.
  const attaching = terminal.attaching && !screenReadFailing;

  // Issue #3179: the agent is still launching. The pane shows "<agent> を起動中…"
  // instead of the half-launched frame, and nothing that drives a dialog is
  // drawn — see `useSessionStartingGate`.
  const startingGate = useSessionStartingGate(
    sessionStartingScopeKey(worktreeId, resolvedInstanceId),
    terminal.startingSince,
  );
  const isStarting = startingGate.starting;

  // Issue #2766: direct-input mode. Deliberately NOT hung off `showNav` /
  // `showEscapeHatch` / `showPrompt` — every one of those is a detection
  // verdict, and this mode exists for the frames detection cannot read. It is
  // therefore available on both surfaces and under every combination of flags.
  const [directInputOpen, setDirectInputOpen] = useState(false);

  // Close when this pane starts pointing somewhere else. The bar holds focus
  // and swallows keys; carrying it across a worktree / tool / instance change
  // would type the next thing the user presses into a different agent.
  useEffect(() => {
    setDirectInputOpen(false);
  }, [worktreeId, cliToolId, resolvedInstanceId]);

  // Close when the session goes away. The route 404s without a tmux session, so
  // an open bar would answer every keystroke with the error line; separate from
  // the effect above so a session coming back up does not close it.
  useEffect(() => {
    if (!terminal.isRunning) setDirectInputOpen(false);
  }, [terminal.isRunning]);

  // Resolved out here, not inside `footerSlot`. `t` is a fresh closure on every
  // render (next-intl's, and the suite's mock), so listing IT as a dependency
  // would re-run the footer memo every render and quietly turn the memo into
  // dead weight — and, worse, make a MISSING dependency undetectable by test.
  // These are strings: the dependency array compares them by value.
  const directInputToggleLabel = t('directInput.toggle');
  const directInputToggleAria = t('directInput.toggleAria');

  const handleDirectInputToggle = useCallback(() => {
    setDirectInputOpen((open) => !open);
  }, []);

  const handleDirectInputClose = useCallback(() => {
    setDirectInputOpen(false);
  }, []);

  // Issue #2755 / #3397 / #3821: see `shouldShowPromptPanel`.
  const showPrompt = shouldShowPromptPanel({
    visible: prompt.visible,
    isStarting,
    autoYesEnabled,
    data: prompt.data,
    answerable: prompt.answerable,
    autoYesDecision: prompt.autoYesDecision,
  });

  // Issue #2869: the same prompt window shown again after two Sends in a row
  // (refused, or delivered to a frame that did not react) points the user at
  // direct input. Counted only on a window the user can see: `showPrompt`
  // declared above (before the handler that calls `markSubmitted`) and not
  // hidden behind another split's maximize (#3332). A hidden split still
  // DRAWS its panel (under `display: none`) so the answer being edited in it
  // survives the round trip; it just counts nothing.
  const hiddenByMaximize = useTerminalSplitHidden();
  const countPrompt = showPrompt && !hiddenByMaximize;
  const {
    showStuckHint: showPromptStuckHint,
    markSubmitted: markPromptSubmitted,
  } = usePromptStuckCounter({
    promptData: countPrompt ? prompt.data : null,
    targetKey: `${worktreeId}:${cliToolId}:${resolvedInstanceId}`,
  });

  // The hint's link. Only offered while the session is live: the direct-input
  // route 404s without one, and the effect above closes the bar in that state.
  const handleSwitchToDirectInput = useCallback(() => {
    setDirectInputOpen(true);
  }, []);

  // Issue #744: this split's OWN message history, fetched independently by its
  // cliToolId. `state.messages` in the parent is server-filtered to the active
  // CLI tab, so it cannot represent split A=Claude and split B=Codex at once.
  const {
    messages: splitMessages,
    isLoading: splitMessagesLoading,
    readFailing: historyReadFailing,
    refresh: refreshSplitMessages,
  } = useSplitMessages({
    worktreeId,
    cliToolId,
    instanceId: resolvedInstanceId,
    limit: historyDisplayLimit,
    includeArchived: showArchived,
    enabled: !disabled,
  });

  const {
    messages: mergedMessages,
    sendOptimistic,
    retry: retryPending,
    discard: discardPending,
  } = useOptimisticPaneMessages({
    worktreeId,
    serverMessages: splitMessages,
    onSent: refreshSplitMessages,
    // Issue #4345 1c 再指示 2: a send not sent (the page's gate refused it) goes back to the composer.
    onNotSent: onHistoryInsertToMessage,
    // Issue #4535 r7 (INV-V2a): a send the fence stopped goes back into THIS split's composer's draft
    // with its tag (the same split `onHistoryInsertToMessage` inserts into).
    retargetDraftKey: getSplitDraftKey(worktreeId, splitIndex),
    // Issue #4638: a send whose answer leaves its outcome unknown is kept in that draft's value (its
    // [terminal] surface shows no row: the composer shows it and asks before the same text goes again).
    recordUnknownMarks: true,
  });

  // Issue #744: History visible/width. MVP keeps this common across splits
  // (single useHistoryPaneState instance per pane, all reading the same
  // localStorage-backed state). Width is applied relative to THIS split's inner
  // area, not the whole desktop.
  const { visible: historyVisible, width: historyWidth, toggle: toggleHistory, setWidth: setHistoryWidth } =
    useHistoryPaneState();
  const historyContainerRef = React.useRef<HTMLDivElement>(null);
  // Issue #5036: whichever output box is mounted (terminal or chat).
  const outputBoxRef = React.useRef<HTMLDivElement>(null);

  const handleHistoryResize = useCallback(
    (deltaPx: number) => {
      const container = historyContainerRef.current;
      if (!container) return;
      const w = container.offsetWidth;
      if (w === 0) return;
      const percentDelta = (deltaPx / w) * 100;
      setHistoryWidth(historyWidth + percentDelta);
    },
    [historyWidth, setHistoryWidth],
  );

  // Issue #4703 (K13): auto-follow is a per-tool surface decision read from one
  // table (opencode / copilot / opencode-v2 draw their TUIs in the alternate
  // screen with menus at the top; following the tail would hide them).
  const disableAutoFollow = shouldDisableAutoFollow(cliToolId);

  // Issue #1172 / #2049: several TUIs pin a tall pane and pad the layout with
  // hundreds of blank rows; compact them for display only (raw output
  // untouched). The policy lives in one config module so this PC declaration and
  // the mobile one in `MobileTerminalTab` cannot drift apart.
  const { compactTuiLayoutPadding, preservePaintedPanelRows } = useMemo(
    () => getTerminalDisplayCompaction(cliToolId),
    [cliToolId],
  );

  const handleAutoScrollChange = useCallback(
    (enabled: boolean) => setAutoScroll(enabled),
    [setAutoScroll],
  );

  const handleMessageSent = useCallback(
    (sentCli: CLIToolType) => {
      void refresh();
      // Issue #744 / S1-006: refresh THIS split's history immediately rather
      // than relying on the parent's activeCliTab-scoped refresh.
      void refreshSplitMessages();
      onMessageSent?.(sentCli);
    },
    [refresh, refreshSplitMessages, onMessageSent],
  );

  const handleDiscardPending = useDiscardPending(discardPending, onHistoryInsertToMessage);

  // Issue #4345 1c: the page's registration holder (none outside a worktree page).
  const handoffOwner = useHandoffPageOwner();
  const handlePromptRespond = useCallback(
    async (answer: string, decisionId?: string | null): Promise<void> => {
      // Issue #4345 1c 再指示 2 (K1): the press's token — the gate reads its registration.
      const operation = beginHandoffPageOperation(handoffOwner);
      // Issue #2869: remember which window this Send was made from, so the
      // next display can tell whether it changed anything.
      markPromptSubmitted();
      setPromptAnswering(true);
      let outcome: PromptResponseOutcome;
      // Issue #4031: a failure stopped part-way (keys may be on the pane).
      let partial = false;
      try {
        // Issue #1932: an approval the agent named by id goes to `/respond`,
        // which delivers the verdict over the agent's own API. It cannot go to
        // `/prompt-response`: that route re-captures the pane and refuses with
        // `prompt_no_longer_active` when nothing parses, which for the dialogs
        // that HAVE a decision id is every one of them — that refusal is the
        // whole reason this path exists.
        //
        // Issue #1738: `prompt.data` may be the degraded structured form (#1725),
        // and `promptType` on this body is a PromptType — a union the
        // unclassified sentinel is deliberately not a member of. Passing null
        // for it sends no promptType at all, which is the truthful answer to
        // "what kind of prompt is this?" when nobody could read the dialog.
        const requestBody = decisionId
          ? // Same rule as buildPromptResponseBody: the primary instance is
            // named by the tool id server-side, so sending it would be noise.
            buildDecisionRespondBody(decisionId, answer, cliToolId, resolvedInstanceId)
          : buildPromptResponseBody(
              answer,
              cliToolId,
              // #3184: type narrowing only — `buildPromptResponseBody` takes the
              // closed `PromptData` union (#1725); what is shown and which route
              // answers are decided by the shared view (`promptDecisionId`).
              isAnswerablePromptData(prompt.data) ? prompt.data : null,
              resolvedInstanceId,
            );
        // Issue #4345 1c: the answer's 401 reaches the gateway before the reply is read.
        const response = await fetchForHandoffPage(
          handoffOwner,
          decisionId
            ? `/api/worktrees/${worktreeId}/respond`
            : `/api/worktrees/${worktreeId}/prompt-response`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Issue #4684 PR2: a new key for each press, in the one body both routes are sent — so
            // neither route's branch can go without it. The network's own resend carries the same key.
            body: JSON.stringify({ ...requestBody, operationKey: newSendOperationKey() }),
          },
          handoffPageOperationOptions(operation),
        );
        ({ outcome, partial } = await readPromptResponseReply(response));
      } catch (err) {
        // Issue #4345 1c 再指示 2 (K1): not sent (the page's gate refused it) — nothing happened: no
        // toast, the card stays.
        if (isHandoffPageOperationRefused(err)) {
          setPromptAnswering(false);
          return;
        }
        // The request got no reply at all. Issue #4714 item 4: it may have arrived (cut before the
        // headers) — read as part-way, so the user looks before answering again.
        console.error('[TerminalSplitPaneContent] prompt response error:', err);
        ({ outcome, partial } = noReplyPromptResponse());
      }
      try {
        // Issue #2468: a refusal is a 200 `{ success: false, reason }` —
        // `prompt_no_longer_active` when the re-captured pane no longer reads as
        // the dialog — so `ok` alone is not "answered". Clearing the card on a
        // refusal hid a dialog that was still open: the next poll put it
        // straight back, and nothing ever said why the answer went nowhere.
        // Issue #3292: the same holds for a reply that is not 2xx and for no
        // reply at all, which used to reach the console and nobody else. Only
        // `answered` clears the card; everything else says so and leaves it.
        if (outcome === 'answered') {
          clearPrompt();
        } else {
          const notice = promptResponseNotice(outcome, partial);
          showToast?.(t(notice.messageKey), notice.type);
        }
        await refresh();
      } finally {
        setPromptAnswering(false);
      }
    },
    [worktreeId, cliToolId, resolvedInstanceId, prompt.data, setPromptAnswering, clearPrompt, refresh, showToast, t, markPromptSubmitted, handoffOwner],
  );

  const handlePromptDismiss = useCallback(() => {
    clearPrompt();
  }, [clearPrompt]);

  // Issue #2254: the chat surface draws its own copy of these two, inside the
  // dialog card and directly under the frame they act on. Before this Issue the
  // footer was rendered in BOTH modes (`footer={footerSlot}` below is
  // unconditional) and neither gate looked at `surfaceMode`, so switching to
  // chat left `NavigationButtons` under the composer, twelve rows away from a
  // selection list the surface was simultaneously telling the user it could not
  // show. `PromptPanel` is deliberately NOT gated: it is the composer's own
  // control for an answerable wait, the chat surface never draws one (see
  // `ChatSurface`'s "What this deliberately does NOT do"), and hiding it in chat
  // mode would take away the only way to answer an ordinary yes/no.
  const isChatSurface = surfaceMode === 'chat';

  // The frame-level facts, independent of which surface is showing. Kept apart
  // from the render gates below so the `!isSelectionListFrame` term in the
  // escape-hatch condition keeps meaning "a selection list is on screen" rather
  // than becoming "the footer happens to be drawing the nav pad".
  const isSelectionListFrame = terminal.isSelectionListActive;
  // Issue #3179: see `shouldShowNav`.
  const showNav = shouldShowNav({ isSelectionListFrame, isChatSurface, isStarting });
  // Issue #3999: this split's OWN frame is a plan review — the one its
  // `SelectionListKeys` / chat card draws the controls for. The composer reads
  // it to stop a send the server would refuse. Not the controller's poll: that
  // one follows the primary instance, not this split's alias.
  const planReviewActive = useMemo(
    () =>
      isPlanReviewUp({
        isSelectionListActive: terminal.isSelectionListActive,
        isPagerActive: terminal.isPagerActive,
        reading: readSelectionListFrame(terminal.isSelectionListActive ? terminal.output : null),
        cliToolId,
      }),
    [terminal.isSelectionListActive, terminal.isPagerActive, terminal.output, cliToolId],
  );
  // Issue #2406: "this pane's agent is generating right now". The merged status
  // verdict is the only field that answers that question -- `terminal.isRunning`
  // has meant "a tmux session exists and is healthy" since Issue #2238, so it is
  // true for an agent sitting idle at its prompt. Same expression `ChatSurface`
  // gates its in-flight bubble on (`live.sessionStatus === 'running'`), so both
  // halves of the split read one verdict.
  //
  // Issue #2810: except for a pane whose title bar reads "cannot tell"
  // (`cliStatusUnclassified`, i.e. `isUnclassifiedCliStatus` of the entry the
  // phone's composer reads its `isProcessing` from). That `running` is the
  // detector's floor, not an observation of a turn, so the toast does not call
  // the session busy — the same answer the phone gives since Issue #2775.
  const isGenerating = terminal.sessionStatus === 'running' && !cliStatusUnclassified;
  // Issue #1932: the approval this pane's dialog addresses, when the payload
  // names one. Null for every scraper-read prompt and for every source that
  // publishes no per-decision id, which is what keeps those on the pane path.
  //
  // Issue #3184: read off the shared view, whose `decisionId` is non-null
  // exactly when the payload is answered over the agent's API — an id with
  // nothing addressable behind it no longer reaches the panel as one.
  // Read off the view, unlike the phone sheet's read of the payload's own id
  // (WorktreeDetailRefactored): the panel takes the id as a prop and shows what
  // the view says (PromptPanel `panelPromptView`). The two agree today.
  const promptDecisionId = derivePromptView(prompt.data)?.decisionId ?? null;
  // Issue #2945: the approval verdicts in the tool's own words (OpenCode V2
  // draws `Always allow`); the numbers they send are unchanged.
  const panelPromptData = useMemo(
    () => withToolDecisionLabels(prompt.data, cliToolId),
    [prompt.data, cliToolId],
  );

  // Issue #1017 / #1494: see `shouldShowEscapeHatch`.
  const showEscapeHatch = shouldShowEscapeHatch({
    isUnclassifiedActive: terminal.isUnclassifiedActive,
    isSelectionListFrame,
    promptVisible: prompt.visible,
    isChatSurface,
    isStarting,
  });

  // Issue #1879: the unsent-input bar. Its gate is the composer's CONTENTS and
  // nothing else — not isUnclassifiedActive, not isSelectionListActive, not
  // prompt.visible. Those three gates exist so a stray Enter cannot reach a live
  // input line; this bar shows the user the exact text before they aim an Enter
  // at it, which is a different act. Blank composer (including a frame where all
  // that is on screen is the CLI's dim placeholder — Claude's suggestion, or
  // codex's since #1890 — which `extractComposerText` has already dropped) means
  // no bar, so the "no Enter affordance when the box is empty" property holds.
  const showUnsentComposerBar = hasUnsentComposerText(terminal.composerText);
  // Issue #3954: the Clear result outlives the bar (a dialog empties composerText).
  const {
    notice: clearNotice,
    setNotice: setClearNotice,
    dismiss: dismissClearNotice,
  } = useClearNotice(clearTargetKey(worktreeId, cliToolId, resolvedInstanceId));

  // Issue #2095: opencode's sidebar sharing rows with the transcript. Its own
  // gate, on the frame's GEOMETRY and the tool, and deliberately not folded into
  // `showEscapeHatch` even though the same frame usually raises both: the hatch
  // offers arrow keys for an overlay nobody could parse, and this names a cause
  // and a keystroke the hatch cannot send. Judged on `realtimeSnippet` — the
  // same 100 rows the server judges `paneObstruction` on — so the notice and
  // `capture --json` cannot disagree about one frame.
  const showOpencodeSidebarNotice = hasOpenCodeSidebarObstruction(
    cliToolId,
    terminal.realtimeSnippet || terminal.output,
  );

  // Issue #744: the embedded HistoryPane for THIS split. Receives this split's
  // own messages (useSplitMessages) and the per-split highlight namespace via
  // `splitIndex`. Insert routing targets this split (S3-005). No client-side
  // cliToolId filter — messages are pre-filtered by the fetch (S1-008).
  // Issue #744 / #2193: ONE prop list, two possible mounts. The collapsible
  // History column and the chat output surface are the same pane over the same
  // messages; the only difference is the collapse affordance, which the chat
  // surface must not have — collapsing the OUTPUT would leave the split showing
  // nothing at all. Kept as a props object rather than two JSX copies so the
  // two can never be handed different messages or a different filter.
  // Issue #4503: a send whose outcome is unknown is checked on this split's terminal.
  const showTerminalSurface = useCallback(() => handleSurfaceModeChange('terminal'), [handleSurfaceModeChange]);
  const historyPaneProps = useMemo(
    () => ({
      messages: mergedMessages,
      worktreeId,
      onFilePathClick: onFilePathClick ?? (() => {}),
      isLoading: splitMessagesLoading,
      historyReadFailing,
      className: 'h-full',
      showToast,
      onInsertToMessage: onHistoryInsertToMessage,
      onRetryPending: retryPending,
      onDiscardPending: handleDiscardPending,
      onCheckTerminal: showTerminalSurface,
      showArchived,
      onShowArchivedChange,
      historyDisplayLimit,
      onHistoryDisplayLimitChange,
      historyUserOnly,
      onHistoryUserOnlyChange,
      splitIndex,
      cliToolId,
    }),
    [
      mergedMessages,
      retryPending,
      handleDiscardPending,
      showTerminalSurface,
      worktreeId,
      onFilePathClick,
      splitMessagesLoading,
      historyReadFailing,
      showToast,
      onHistoryInsertToMessage,
      showArchived,
      onShowArchivedChange,
      historyDisplayLimit,
      onHistoryDisplayLimitChange,
      historyUserOnly,
      onHistoryUserOnlyChange,
      splitIndex,
      cliToolId,
    ],
  );

  const historyPaneSlot = useMemo(
    () => <HistoryPane {...historyPaneProps} onCollapse={toggleHistory} />,
    [historyPaneProps, toggleHistory],
  );

  const terminalDisplaySlot = useMemo(
    () => (startingGate.noticeVisible && startingGate.startingSince !== null ? (
      // Issue #3179: in the terminal's own box, so the split keeps its layout.
      <SessionStartingNotice
        cliToolId={cliToolId}
        startingSince={startingGate.startingSince}
        onShowTerminal={startingGate.revealTerminal}
      />
    ) : (
      <TerminalDisplay
        output={terminal.output}
        isActive={terminal.isRunning}
        attaching={attaching}
        isThinking={terminal.isThinking}
        autoScroll={terminal.autoScroll}
        onScrollChange={handleAutoScrollChange}
        disableAutoFollow={disableAutoFollow}
        compactTuiLayoutPadding={compactTuiLayoutPadding}
        preservePaintedPanelRows={preservePaintedPanelRows}
        splitIndex={splitIndex}
      />
    )),
    [
      startingGate.noticeVisible,
      startingGate.revealTerminal,
      startingGate.startingSince,
      splitIndex,
      cliToolId,
      terminal.output,
      terminal.isRunning,
      attaching,
      terminal.isThinking,
      terminal.autoScroll,
      handleAutoScrollChange,
      disableAutoFollow,
      compactTuiLayoutPadding,
      preservePaintedPanelRows,
    ],
  );

  // Issue #2193: the chat output surface — the split's own transcript, with no
  // collapse button of its own (collapsing the OUTPUT would leave the split
  // showing nothing). Issue #2446 wraps it in `chatSlot` below, which puts the
  // History column beside it exactly as the terminal row does.
  //
  // Theme-following on purpose: the terminal is a permanently dark island
  // because it mirrors a fixed xterm palette, and this surface is a transcript,
  // so it keeps HistoryPane's own token-driven light/dark behavior. No
  // light-on-dark is written here for that reason.
  //
  // Issue #2194: the pane is now wrapped by `ChatSurface`, which adds the live
  // region (generating row / "open the terminal" banner / empty-state line) and
  // the follow-the-tail chip. The transcript itself is still exactly the same
  // `historyPaneProps` the collapsible History column is handed — that object is
  // spread first inside ChatSurface and its identity fields re-applied after, so
  // the two mounts cannot be given different messages or a different filter.
  //
  // `isPromptWaiting` is fed from `prompt.visible`, not from a raw payload flag:
  // `useTerminalPanePolling` folds `isPromptWaiting && promptData` into
  // `prompt.visible` and exposes no separate flag (see ChatSurfaceLiveState). The
  // banner's "a wait nobody could read" case is therefore a visible prompt whose
  // payload is #1708's / #1725's degraded record, which ChatSurface reads
  // itself with `derivePromptView` (Issue #3184).
  const chatLiveState = useChatSurfaceLiveState(terminal, prompt);
  // Issue #3336: while the chat card is open on a selection list it carries
  // opencode's model chords (`OpencodeModelKeys`, inside `SelectionListKeys`),
  // so the footer's `OpencodeQuickKeys` would be the second copy of the same
  // keys. The terminal surface has no card and keeps the strip as it was.
  const hideOpencodeQuickKeys =
    isChatSurface && isChatCardSelectionListOpen(chatLiveState, terminal.output, cliToolId);
  const chatSurfaceSlot = useMemo(
    () => (
      <div
        data-testid={`split-chat-slot-${splitIndex}`}
        aria-label={t('surfaceMode.chatSurfaceLabel')}
        className="flex h-full min-h-0 w-full overflow-hidden bg-surface text-surface-foreground"
      >
        <div className="min-w-0 min-h-0 flex-1 overflow-hidden">
          <ChatSurface
            messages={historyPaneProps.messages}
            worktreeId={worktreeId}
            cliToolId={cliToolId}
            instanceId={resolvedInstanceId}
            history={historyPaneProps}
            live={chatLiveState}
            onSurfaceModeChange={handleSurfaceModeChange}
            // Issue #2254: the dialog card's frame. `terminal.output`, not
            // `terminal.realtimeSnippet` — see `ChatSurfaceProps.frame` for the
            // measurement behind that choice (a codex pane's last 100 rows are
            // blank). `refresh` is the same immediate re-poll the footer's key
            // strips are given, so the card redraws right after a key lands.
            frame={terminal.output}
            onKeysSent={refresh}
          />
        </div>
      </div>
    ),
    [
      historyPaneProps,
      splitIndex,
      t,
      worktreeId,
      cliToolId,
      resolvedInstanceId,
      chatLiveState,
      terminal.output,
      refresh,
      handleSurfaceModeChange,
    ],
  );

  // Issue #744: the collapsible History column and its resizer. When the column
  // is hidden nothing replaces it and the output takes the whole row: Issue
  // #2259 removed the 36px expand strip, which cost 36px per split (108px at 3
  // splits) to duplicate a toggle the Action bar already owns.
  //
  // Issue #2446: BOTH output surfaces compose this same fragment, from the one
  // `useHistoryPaneState` above — which is what makes "show the History column"
  // and its width single settings that survive a mode switch instead of two.
  const historyColumnSlot = useMemo(
    () =>
      historyVisible ? (
        <>
          <div
            // Issue #744: real DOM id so the embedded HistoryPane collapse
            // button's per-split `aria-controls` resolves to this region
            // (the PC-wide HISTORY_PANE_ID is not rendered inside splits).
            // Only ONE surface is mounted at a time, so the id stays unique.
            id={splitHistorySlotId(splitIndex)}
            data-testid={`split-history-slot-${splitIndex}`}
            aria-label="History pane"
            style={{ width: `${historyWidth}%` }}
            className="flex-shrink-0 overflow-hidden min-h-0"
          >
            {historyPaneSlot}
          </div>
          <PaneResizer
            onResize={handleHistoryResize}
            orientation="horizontal"
            ariaValueNow={historyWidth}
          />
        </>
      ) : null,
    [historyVisible, historyWidth, historyPaneSlot, handleHistoryResize, splitIndex],
  );

  // Issue #744: compose [HistoryPane | PaneResizer | TerminalDisplay].
  const terminalSlot = useMemo(
    () => (
      <div
        ref={historyContainerRef}
        data-testid={`split-terminal-row-${splitIndex}`}
        className="flex h-full min-h-0 w-full"
      >
        {historyColumnSlot}
        <div
          ref={outputBoxRef}
          // Issue #2131: the measured half of the pair above. This is the box
          // `TerminalDisplay` fills, so its `getBoundingClientRect().height` IS
          // the "terminal height" the Issue's table reports.
          data-testid={`split-terminal-slot-${splitIndex}`}
          // Issue #2259: hiding the column leaves NOTHING beside the terminal —
          // the 36px `w-9` strip that used to sit here is gone, so the width is
          // written as an explicit 100% rather than left to `flex-grow` alone.
          style={historyVisible ? undefined : { width: '100%' }}
          className="flex-grow overflow-hidden min-w-0 min-h-0 relative"
        >
          {terminalDisplaySlot}
        </div>
      </div>
    ),
    [historyVisible, historyColumnSlot, terminalDisplaySlot, splitIndex],
  );

  // Issue #2446: the chat surface's row — the SAME
  // `[History column | PaneResizer | output]` skeleton as `terminalSlot`, so
  // the column is where the eye already expects it and the Action bar's
  // "History" toggle means one thing in both modes.
  //
  // The column and the chat surface read the same `historyPaneProps`, but they
  // are not two copies of one screen: History clamps an assistant reply to 100
  // characters and pairs it with its prompt (#2232), the chat surface renders
  // the reply whole. Their search highlights cannot collide either — the column
  // paints into `history-search-<splitIndex>` and the transcript into
  // `chat-search-<splitIndex>` (`src/lib/chat/chat-search-namespace.ts`).
  //
  // `historyContainerRef` is attached here as well as on the terminal row:
  // exactly one of the two is mounted, and `handleHistoryResize` measures
  // whichever row is on screen.
  const chatSlot = useMemo(
    () => (
      <div
        ref={historyContainerRef}
        data-testid={`split-chat-row-${splitIndex}`}
        className="flex h-full min-h-0 w-full"
      >
        {historyColumnSlot}
        <div
          ref={outputBoxRef}
          data-testid={`split-chat-output-${splitIndex}`}
          // Issue #2259's rule, applied to this surface: with the column
          // collapsed there is nothing beside the chat surface, so it is given
          // an explicit full width rather than left to `flex-grow` alone.
          style={historyVisible ? undefined : { width: '100%' }}
          className="flex-grow overflow-hidden min-w-0 min-h-0"
        >
          {chatSurfaceSlot}
        </div>
      </div>
    ),
    [historyVisible, historyColumnSlot, chatSurfaceSlot, splitIndex],
  );

  // Issue #5023: the history's failure is told only while a history is on screen
  // (the column, or the chat surface) — it is polled behind a terminal too.
  const readRetry = readRetryKind({
    screenUnreadable: Boolean(screenUnreadable),
    screenFailing: screenReadFailing,
    historyFailing: historyReadFailing && (historyVisible || isChatSurface),
  });

  // Issue #3514: see `buildComposerTarget`.
  const { text: composerTargetText, aria: composerTargetAria } = buildComposerTarget(
    t,
    instance,
    cliToolId,
    branchName,
  );

  const footerSlot = useMemo(
    () => (
      // Issue #2131: `data-testid` so the PC height spec can measure what the
      // footer costs the terminal. The footer is the `flex-shrink-0` half of the
      // pane's flex column; whatever it grows by, TerminalDisplay loses.
      <div ref={setFooterEl} className="space-y-2" data-testid={`split-footer-${splitIndex}`}>
        {/* Issue #5036: first, so it sits right under the screen it is about. */}
        {screenUnreadable ? (
          <TerminalUnreadableNotice lastReadAt={screenUnreadable.lastReadAt} />
        ) : null}
        {/* Issue #5023: the same place, and never beside the line above. */}
        {readRetry ? <PaneReadRetryNotice kind={readRetry} /> : null}
        {/* Issue #3305: the same part the chat surface's card mounts, handed
            the same frame (`terminal.output`, #2809), so the two surfaces
            cannot offer different controls for one selection list. What it
            draws under the arrow pad — number keys, claude's "this session
            only" / "set as default", no `Enter` on a plan review (#2793) — is
            `resolveSelectionListOps`' decision, not this footer's. */}
        {showNav ? (
          <SelectionListKeys
            worktreeId={worktreeId}
            cliToolId={cliToolId}
            instanceId={resolvedInstanceId}
            onKeysSent={refresh}
            frame={terminal.output}
            surface="terminal"
            showPagerKeys={terminal.isPagerActive}
            // Issue #3999: the footer is `flex-shrink-0` — every pixel here
            // comes out of the terminal — so a plan review gets the one-row
            // comment form.
            compact
          />
        ) : null}
        {showEscapeHatch ? (
          <TerminalEscapeHatch
            worktreeId={worktreeId}
            cliToolId={cliToolId}
            instanceId={resolvedInstanceId}
            onKeysSent={refresh}
          />
        ) : null}
        {showUnsentComposerBar ? (
          <UnsentComposerBar
            worktreeId={worktreeId}
            cliToolId={cliToolId}
            instanceId={resolvedInstanceId}
            composerText={terminal.composerText}
            onActionSent={refresh}
            clearNotice={clearNotice}
            onClearNoticeChange={setClearNotice}
          />
        ) : clearNotice ? (
          <UnsentComposerClearNotice notice={clearNotice} onDismiss={dismissClearNotice} />
        ) : null}
        {showOpencodeSidebarNotice ? (
          <OpencodeSidebarNotice
            cliToolId={cliToolId}
            frame={terminal.realtimeSnippet || terminal.output}
          />
        ) : null}
        {showPrompt ? (
          <PromptPanel
            promptData={panelPromptData}
            messageId={prompt.messageId}
            decisionId={promptDecisionId}
            visible={prompt.visible}
            answering={prompt.answering}
            onRespond={handlePromptRespond}
            onDismiss={handlePromptDismiss}
            cliToolName={getCliToolDisplayName(cliToolId)}
            showStuckHint={showPromptStuckHint}
            onSwitchToDirectInput={terminal.isRunning ? handleSwitchToDirectInput : undefined}
            answerable={prompt.answerable}
            autoYesEnterSent={prompt.autoYesEnterSent}
          />
        ) : null}
        {/* Issue #2046: opencode only. The chords opencode's TUI is driven by
            (`tab` agents, `ctrl+p` commands, and the `ctrl+x` leader) have no
            other way in, because this terminal is read-only. Rendered only while
            the pane is live, since the special-keys route 404s otherwise. The
            component itself decides which of its buttons a pane without an agent
            session may press -- see its docblock, and §22 of
            docs/design/opencode-server-live-verification.md for why `ctrl+x b`
            is not among them.
            Issue #2131: `collapsible`. This footer is `flex-shrink-0` and
            `TerminalDisplay` is the only `flex-1 min-h-0` sibling, so every pixel
            the strip takes comes out of the terminal and nothing else: 578px of
            strip across eleven wrapped rows left 64px of terminal in a 3-split
            pane, against 650px in the two splits of the SAME frame that had no
            strip. `layout="desktop"` is what keeps that fold independent of the
            phone's -- separate localStorage key, and OPEN by default here
            because a 1-split pane still keeps 456px of terminal with the strip
            showing. Measured in
            `tests/e2e/desktop-opencode-quick-keys-2131.spec.ts`. */}
        {terminal.isRunning && !hideOpencodeQuickKeys ? (
          <OpencodeQuickKeys
            worktreeId={worktreeId}
            cliToolId={cliToolId}
            instanceId={resolvedInstanceId}
            hasAgentSession={agentSession.session !== null}
            onKeysSent={refresh}
            collapsible
            layout="desktop"
          />
        ) : null}
        {/* Issue #2043: opencode only, and only when opencode has named files.
            Renders nothing at all for every other tool -- see
            OpencodeTurnDiffPanel / hasAgentSessionDiff. Placed directly above
            the composer, beside OpencodeSessionControls, because both are
            opencode-only affordances that act on the conversation in this
            split. */}
        <OpencodeTurnDiffPanel
          worktreeId={worktreeId}
          cliToolId={cliToolId}
          instanceId={resolvedInstanceId}
          diff={agentSession.diff}
          disabled={!terminal.isRunning}
        />
        {/* Issue #2766: directly above the composer, because the two are the
            same gesture seen twice -- one types at the agent, the other types
            at its pane -- and a user who has just failed to get through with a
            message finds the way in on the next row rather than in a menu.
            Gated on `directInputOpen` ALONE: no detection flag, by design. */}
        {directInputOpen ? (
          <DirectInputBar
            worktreeId={worktreeId}
            cliToolId={cliToolId}
            instanceId={resolvedInstanceId}
            onKeysSent={refresh}
            onClose={handleDirectInputClose}
          />
        ) : null}
        {/* Issue #3572: the target line sits on the composer's top border, like
            a fieldset legend, and costs the pane no height. As a row of its own
            it took ~19px (the text plus this footer's `space-y-2` gap) on top
            of #2598's second row, past that Issue's body budget
            (`composer-two-row-2598.spec.ts`). `absolute` takes it out of flow;
            the `relative` wrapper is what pays the gap, once, as the composer
            alone did before #3514. Half of it (5.5px) reaches above the border,
            into the gap or the footer's `p-2`; the other half ends before the
            toolbar, which starts at the form's `py-2`. `z-10` because the form
            is positioned and comes later; `pointer-events-none` so the height
            handle under it still takes a drag. */}
        <div className="relative" data-testid={`split-composer-${splitIndex}`}>
          <div
            data-testid={`split-composer-target-${splitIndex}`}
            aria-label={composerTargetAria}
            title={composerTargetAria}
            className="pointer-events-none absolute left-3 top-0 z-10 max-w-[calc(100%-1.5rem)] -translate-y-1/2 truncate rounded-sm bg-surface-2 px-1 text-[11px] leading-none text-muted-foreground"
          >
            {composerTargetText}
          </div>
          <MessageInput
            worktreeId={worktreeId}
            onMessageSent={handleMessageSent}
            // Issue #1121: delegate the send to the optimistic layer so a pending
            // bubble appears in this split's history immediately.
            onOptimisticSend={sendOptimistic}
            // Issue #4638: on the [terminal] surface (no row in view) the composer shows the sends whose
            // answer left their outcome unknown and asks before the same text goes again.
            paneUnknownMarks={!isChatSurface}
            cliToolId={cliToolId}
            instanceId={resolvedInstanceId}
            isSessionRunning={terminal.isRunning}
            // Issue #3179: no red stop button and no mode control on a launch.
            isSessionStarting={isStarting}
            pendingInsertText={pendingInsertText ?? null}
            onInsertConsumed={onInsertConsumed}
            splitIndex={splitIndex}
            onFocus={onFocus}
            // Issue #3999: no send into this split's plan review.
            planReviewActive={planReviewActive}
            // Issue #2598: this split's stored textarea height, bounded so the
            // body above keeps COMPOSER_PANE_BODY_MIN_HEIGHT_PX. The bound follows
            // the pane (window, #2421 grid rows, maximize, split count) and only
            // bounds what is drawn — see useComposerHeight.
            heightScope={composerHeightScope}
            maxHeight={composerMaxHeight}
            // Issue #806: surface a "queued (session busy)" toast when sending to
            // a session that is still processing the previous task. showToast
            // reuses the existing history toast surface.
            // Issue #2406: sourced from `isGenerating` (the merged status verdict),
            // NOT `terminal.isRunning`. This prop is the toast's ONLY gate, and it
            // is a different question from `isSessionRunning` above (which drives
            // the send button's enabled state and rightly asks about the session).
            // Wired to `isRunning` the toast fired on every send to a live pane,
            // including a ready agent with nothing to queue behind.
            isProcessing={isGenerating}
            showToast={showToast}
            // Issue #2592: the permission-mode button + chip, in the composer's
            // existing action row. Mounted on the FOOTER, which this component
            // renders unconditionally, so the control is present on the terminal
            // surface and on the chat surface alike — the chat surface is the one
            // that needs it most, because it hides the very footer the mode is
            // otherwise only legible from.
            //
            // The gate is passed as data, not decided here: `AgentModeControl`
            // owns `canCycleAgentMode` so the "is a dialog on screen?" rule has one
            // definition and one test. `terminal.sessionStatus` is the same merged
            // verdict `isGenerating` above reads, and the four flags are the same
            // ones the dialog card is driven by (#2254 / #2369) — so the button and
            // the card can never both believe they own the frame.
            agentModeSlot={
              <AgentModeControl
                worktreeId={worktreeId}
                cliToolId={cliToolId}
                instanceId={resolvedInstanceId}
                agentMode={terminal.agentMode}
                sessionStatus={terminal.sessionStatus}
                isPromptWaiting={prompt.visible}
                isSelectionListActive={terminal.isSelectionListActive}
                isDismissablePanelActive={terminal.isDismissablePanelActive}
                isUnclassifiedActive={terminal.isUnclassifiedActive}
                onKeysSent={refresh}
              />
            }
            // Issue #1080: per-split Auto-Yes toggle now lives in the composer's
            // bottom meta row instead of its own full-width footer row.
            autoYesSlot={
              <AutoYesToggle
                enabled={autoYesEnabled}
                expiresAt={autoYesExpiresAt ?? null}
                onToggle={onAutoYesToggle}
                lastAutoResponse={lastAutoResponse ?? null}
                cliToolName={cliToolId}
                inline
                blockedByContract={autoYesBlockedByContract}
                notAnswering={autoYesNotAnswering}
                releasedByRestart={autoYesReleasedByRestart}
                answerMode={autoYesAnswerMode}
                // Issue #4456: a refusal belongs to this pane's instance.
                worktreeId={worktreeId}
                instanceId={resolvedInstanceId}
                instanceAutoYes={autoYesInstances}
              />
            }
            // Issue #2766 / #2797: the direct-input toggle, in the toolbar's end
            // group beside the interrupt button — see `directInputSlot`.
            //
            // ## Why not the meta row (where #2766 put it)
            //
            // #2598's budget is one line of meta row, and in the two-split pane
            // and every pane of the 2x2 grid (431px of row) the hints and a full
            // Auto-Yes had already spent it: 195 + 236 of 431px, against the 87px
            // this toggle needed. So #2766 hid it there. The three-split panes
            // were short of it too, less visibly: the toggle sat at the END of
            // the Auto-Yes half, which scrolls sideways, so a narrow pane drew
            // it and scrolled it out of sight. How much of the 78px toggle was
            // painted, in Chromium at 1440x900 (measured with
            // tests/e2e/composer-two-row-2598.spec.ts before this change):
            //
            //   | row   | Auto-Yes off | Auto-Yes on  |
            //   |-------|--------------|--------------|
            //   | 174px | 10px         | 0            |
            //   | 228px | 63px         | 4px          |
            //   | 271px | whole        | 47–51px      |
            //   | 411px | whole        | whole        |
            //   | 431px | not drawn    | not drawn    |
            //
            // The toolbar's end group is on screen at every width, and it sits
            // directly under the bar this opens.
            //
            // ## What it costs the toolbar
            //
            // Nothing where the pane is wide enough. The toolbar's start group
            // takes whatever the end group leaves, and its natural content —
            // attach (36px) + gap + mode control — is 189px for claude and 323px
            // for codex, whose control carries its #2592 caution. The toggle is
            // an icon (24px + 4px gap) below DIRECT_INPUT_LABEL_MIN_CONTAINER_PX
            // and prints its label from there up:
            //
            //   | row   | start group gets | codex needs | claude needs |
            //   |-------|------------------|-------------|--------------|
            //   | 431px | 363px (icon)     | 323px       | 189px        |
            //   | 910px | 769px (label)    | 323px       | 189px        |
            //
            // Measured as `MEASURE-2797`. The two narrowest three-split panes had
            // no slack before this toggle came (the 174px row's start group was
            // exactly attach + claude's 94px control, the 271px row's exactly
            // attach + codex's 191px), so there the mode control gives 28px up:
            // its chip and caution truncate, by #2597's design — claude's chip in
            // the 174px row down to its padding — while the mode button stays
            // whole. Of the two, the chip is what the pane can spare: the button
            // still names the mode in its `aria-label`, and nothing else on the
            // pane stands in for this toggle.
            //
            // Keep the literals as literals: Tailwind scans source text, so an
            // interpolated class generates no CSS and the label would be hidden
            // at every width (the #2131 rule, restated in composer-layout).
            directInputSlot={
              <button
                type="button"
                data-testid="direct-input-toggle"
                aria-pressed={directInputOpen}
                aria-label={directInputToggleAria}
                title={directInputToggleAria}
                disabled={!terminal.isRunning}
                onClick={handleDirectInputToggle}
                className={`shrink-0 inline-flex items-center gap-1 h-[22px] px-1 @min-[520px]:px-2 rounded-md border text-[11px] font-medium leading-none whitespace-nowrap transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  directInputOpen
                    ? 'bg-info-subtle border-info-border text-info-foreground'
                    : 'bg-surface border-border text-muted-foreground hover:bg-muted'
                }`}
              >
                <Keyboard size={14} aria-hidden="true" className="shrink-0" />
                <span className="hidden @min-[520px]:inline" data-testid="direct-input-toggle-label">
                  {directInputToggleLabel}
                </span>
              </button>
            }
          />
        </div>
      </div>
    ),
    [
      // Issue #5036.
      screenUnreadable,
      // Issue #5023.
      readRetry,
      showNav,
      showPrompt,
      showEscapeHatch,
      showUnsentComposerBar,
      clearNotice,
      setClearNotice,
      dismissClearNotice,
      // Issue #2095: the notice's gate, and the frame it re-reads to render.
      // Issue #3305: `terminal.output` is also the frame the selection-list
      // controls are decided from.
      showOpencodeSidebarNotice,
      terminal.realtimeSnippet,
      terminal.output,
      // Issue #2046: the opencode quick-key strip's session gate.
      agentSession.session,
      // Issue #3336: and its chat-card gate.
      hideOpencodeQuickKeys,
      terminal.composerText,
      // Issue #2592: the mode control's value and its four gate inputs.
      // `terminal.isSelectionListActive` / `isUnclassifiedActive` reach the memo
      // through `showNav` / `showEscapeHatch` above, but those are derived and
      // also carry `!isChatSurface` — the gate reads the raw flags, so the raw
      // flags are what has to be listed.
      terminal.agentMode,
      terminal.sessionStatus,
      terminal.isSelectionListActive,
      terminal.isDismissablePanelActive,
      terminal.isUnclassifiedActive,
      terminal.isPagerActive,
      worktreeId,
      cliToolId,
      resolvedInstanceId,
      refresh,
      // Issue #2945: `prompt.data` relabelled — see `panelPromptData`.
      panelPromptData,
      prompt.messageId,
      promptDecisionId,
      prompt.visible,
      prompt.answering,
      // Issue #2870: PromptPanel's `answerable`.
      prompt.answerable,
      // Issue #3397: PromptPanel's `autoYesEnterSent`.
      prompt.autoYesEnterSent,
      handlePromptRespond,
      handlePromptDismiss,
      // Issue #2869: the stuck hint under the panel, and its link.
      showPromptStuckHint,
      handleSwitchToDirectInput,
      handleMessageSent,
      sendOptimistic,
      terminal.isRunning,
      // Issue #3179: the composer's stop / mode gate.
      isStarting,
      // Issue #2406: the composer's queued-send toast gate.
      isGenerating,
      pendingInsertText,
      onInsertConsumed,
      splitIndex,
      onFocus,
      // Issue #3999: the composer's send guard.
      planReviewActive,
      autoYesEnabled,
      autoYesExpiresAt,
      autoYesBlockedByContract,
      autoYesNotAnswering,
      autoYesReleasedByRestart,
      autoYesAnswerMode,
      lastAutoResponse,
      onAutoYesToggle,
      // Issue #2766: the bar's ONLY gate. Leaving it out of this list is the
      // failure this file is most prone to -- the toggle flips, the memo does
      // not re-run, and the bar never appears.
      directInputOpen,
      handleDirectInputToggle,
      handleDirectInputClose,
      directInputToggleLabel,
      directInputToggleAria,
      // Issue #806: toast surface for the "queued (session busy)" hint.
      showToast,
      // Issue #2598: the composer's height scope and bound.
      composerHeightScope,
      composerMaxHeight,
      // Issue #2043: the poll gives this a stable identity between turns (see
      // `agentSessionSignature`), so it re-runs the memo when the file list
      // actually changes and not on every 2s poll that repeats it.
      agentSession.diff,
      // Issue #3514: the "To: <agent> · <branch>" line (strings, memo-safe).
      composerTargetText,
      composerTargetAria,
    ],
  );

  // Issue #1171: alias-first display name for THIS split's session, snapshotted
  // into the kill target and shown in the End button tooltip / aria-label.
  const endTargetLabel = getInstanceLabel(instance ?? { cliTool: cliToolId });

  // Issue #1171: build this split's own kill-target snapshot and request the
  // confirm dialog. Uses THIS split's cliToolId / resolved instanceId, so a
  // non-focused split terminates exactly the session it displays.
  const handleRequestSessionEnd = useCallback(() => {
    onRequestSessionEnd?.({
      cliToolId,
      instanceId: resolvedInstanceId,
      label: endTargetLabel,
    });
  }, [onRequestSessionEnd, cliToolId, resolvedInstanceId, endTargetLabel]);

  // Issue #1171: the End (×) button, rendered as `headerExtras` (Dropdown-adjacent).
  // Shown ONLY when THIS split's own session is running (terminal.isRunning) —
  // independent of other splits or the DesktopHeader — and never during
  // attaching / stopped states. Memoized so a steady polling tick (isRunning
  // unchanged) does not recreate the element and re-render the memoized
  // TerminalSplitPane.
  const endSessionExtras = useMemo(() => {
    if (!onRequestSessionEnd || !terminal.isRunning) return null;
    const label = t('terminal.endSessionFor', { name: endTargetLabel });
    return (
      <Tooltip content={label} placement="bottom">
        <button
          type="button"
          onClick={handleRequestSessionEnd}
          aria-label={label}
          data-testid={`terminal-end-session-button-${splitIndex}`}
          className="flex items-center justify-center p-0.5 rounded text-muted-foreground hover:text-danger focus:text-danger hover:bg-danger/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-danger/50 transition-colors"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </Tooltip>
    );
  }, [onRequestSessionEnd, terminal.isRunning, t, endTargetLabel, handleRequestSessionEnd, splitIndex]);

  // Issue #4117: this split's role. Memoized like the End button above, for the same
  // reason. The status is what makes it read again: launches are recorded as a
  // session starts and turns over. The restart is that same End.
  const roleStatus = useMemo(
    () => (
      <SplitRoleStatus
        worktreeId={worktreeId}
        instanceId={resolvedInstanceId}
        splitIndex={splitIndex}
        sessionStatus={cliStatus}
        isRunning={terminal.isRunning}
        onRestart={onRequestSessionEnd ? handleRequestSessionEnd : undefined}
      />
    ),
    [worktreeId, resolvedInstanceId, splitIndex, cliStatus, terminal.isRunning, onRequestSessionEnd, handleRequestSessionEnd],
  );

  // Issue #2042: hand this split's session facts up. In an effect rather than
  // in render because it writes the parent's state, and only when the snapshot
  // identity actually moved — the poller holds it stable across the polls that
  // repeat the same numbers, so this fires roughly once a turn.
  useEffect(() => {
    onAgentSessionChange?.(resolvedInstanceId, agentSession);
  }, [onAgentSessionChange, resolvedInstanceId, agentSession]);

  // Issue #2042: `agentModel` arrives already composed (`model · effort`); this
  // re-enters the shared formatter to put the persona in front of it, so the
  // pane header and the header pill's tooltip cannot word it differently. Null
  // agent (every tool but opencode) returns the string unchanged.
  const {
    model: paneAgentModel,
    usage: paneAgentUsage,
    usageDetail: paneAgentUsageDetail,
  } = buildPaneSessionLabels(agentModel, agentSession, t, locale);
  return (
    <>
      {/* Issue #5036: the last row stays in view as the notice comes and goes. */}
      <KeepTailInView
        marked={screenUnreadable ? 'unreadable' : readRetry}
        boxRef={outputBoxRef}
        followTerminal={terminal.autoScroll && !disableAutoFollow}
      />
      <TerminalSplitPane
        worktreeId={worktreeId}
        splitIndex={splitIndex}
        cliToolId={cliToolId}
        instanceId={resolvedInstanceId}
        instance={instance}
        availableInstances={availableInstances}
        onInstanceChange={onInstanceChange}
        headerExtras={endSessionExtras}
        // Issue #1079: the derived agent status now renders as a StatusDot inside
        // the selector trigger (session title bar). BranchStatus ⊂ StatusDotStatus.
        status={cliStatus}
        // Issue #2775: the "cannot tell" ring for a `ready` nothing read.
        statusUnclassified={cliStatusUnclassified}
        statusHeldSince={cliStatusHeldSince}
        // Issue #1783: the model the agent reported, shown beside the alias.
        // Issue #2042 prefixes the persona when the agent named one.
        agentModel={paneAgentModel}
        // Issue #2042: cost / context, as a second muted chip.
        agentUsage={paneAgentUsage}
        agentUsageDetail={paneAgentUsageDetail}
        roleStatus={roleStatus}
        onFocus={onFocus}
        attaching={attaching}
        // Issue #2193: the header control's pressed state, and the body it names.
        surfaceMode={surfaceMode}
        onSurfaceModeChange={handleSurfaceModeChange}
        // Issue #2261: the title bar's half of the maximize toggle.
        isMaximized={isMaximized}
        onToggleMaximize={onToggleMaximize}
        maximizeDisabled={maximizeDisabled}
        // Issue #3514: the selected-split frame, and End in the "…" menu under
        // the same condition the × button uses (a handler and a live session).
        showFocusFrame={showFocusFrame}
        onEndSession={onRequestSessionEnd && terminal.isRunning ? handleRequestSessionEnd : undefined}
        terminal={surfaceMode === 'chat' ? chatSlot : terminalSlot}
        footer={footerSlot}
        bodyRef={setPaneBodyEl}
        // Issue #786 / #869: drag-drop pass-through (optional; inert when omitted).
        onDropInstance={onDropInstance}
        draggedInstanceId={draggedInstanceId}
      />
    </>
  );
});

export default TerminalSplitPaneContent;
