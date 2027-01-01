'use client';

/**
 * SessionTile — one worktree's live conversation, as a fixed-height card
 * (Issue #2509, Epic #2508 Phase 1; terminal surface in Issue #2510, Phase 2;
 * composer and Auto-Yes in Issue #2512, Phase 4).
 *
 * The `/sessions` tile layout exists so several agents can be watched at once
 * without opening a worktree screen per agent. What makes that possible is that
 * this component is *self-contained*: hand it a worktree row from the list cache
 * the page already holds and whether it is on screen, and it mounts its own
 * poller, its own history fetch, its own chat surface and its own composer.
 *
 * ## Why this is modelled on MobileTerminalTab and not TerminalSplitPaneContent
 *
 * The PC split's content component wants fifteen-odd props from a parent that
 * owns the whole worktree screen — `useWorktreeDetailController`'s reducer, the
 * composer, the file panel, the roster. None of that exists on `/sessions`, and
 * reproducing it per tile is the version of this feature that never ships.
 * `MobileTerminalTab` had already solved the same problem for the phone (five
 * props, everything else its own), so this follows the same arrangement: own
 * `useTerminalPanePolling`, own `useSplitMessages`, hand both to `ChatSurface`.
 *
 * ## The composer (Issue #2512)
 *
 * Watching several sessions is mostly waiting, and the reply a tile most often
 * needs is one line ("yes", "continue"). Phase 1 left that to the worktree
 * screen; this puts `MessageInput` at the bottom of the card, on both surfaces,
 * with the same optimistic layer the worktree screen has:
 *
 * - **`usePendingMessages` (#1121) lives here**, next to `useSplitMessages`,
 *   because it has to merge into the array the transcript renders. The send is
 *   `worktreeApi.sendMessage` → `POST /send` — the worktree screen's path, with
 *   this tile's `(cliToolId, instanceId)` — so what a tile sends is the same row
 *   in the same instance's history the worktree screen reads. Retry / discard
 *   ride `ChatSurface`'s and `HistoryPane`'s existing callbacks; a discarded
 *   message goes back into the composer.
 * - **Connectivity is wired (#2503 / #2535).** A send made while the connection
 *   is known to be down is parked, not failed, and resent once when the server
 *   answers. The verdict comes in as a prop because `SessionTileGrid` reads ONE
 *   for the whole wall — see {@link SessionTileProps.connectivity}.
 * - **Prompt answers are not new.** `ChatSurface`'s dialog card (#2254) already
 *   answers selection lists, pagers and waits; the composer adds free text.
 *
 * Mounted only while the tile is on screen, like the body: `MessageInput`
 * fetches its slash-command catalog when it mounts, and an off-screen tile must
 * not cost a request (#2509). A half-typed draft mostly survives that: it is
 * saved 500ms after the last keystroke, so what was typed in the last half second
 * before the tile left the screen is lost. It is persisted per instance
 * (`draftScope="instance"`, Issue #4419): the tile switches its instance in
 * place, so a draft kept per worktree (the worktree screen's split-0 key, as
 * before #4419) showed what was typed for one instance in another's composer,
 * and sent it there. Text handed back to the composer (a discarded send, a send
 * refused because of its role) goes to the instance it was sent to: into the
 * composer when that instance is on screen, otherwise into its stored draft,
 * which the composer restores when the instance is shown again (and which a
 * second tile showing that instance takes in at once — `subscribeDraftAppend`).
 *
 * ## Auto-Yes (Issue #2512)
 *
 * The toggle sits in the composer's meta row, where the worktree screen has it
 * (#1080), and is the selected instance's. Its state rides the list payload the
 * page already polls; see `useSessionTileAutoYes` for why that is not a request
 * per tile, and for how a toggle is shown before the list has caught up.
 *
 * ## Two surfaces, chat first (Issue #2510)
 *
 * The output starts as `chat`, and stays there until the tile is switched. That
 * is what satisfies the "conversation history is visible" requirement with no
 * extra pane, and a transcript is variable-width text with no width problem.
 * `ChatSurface` still draws its dialog card for the frames chat cannot express
 * (a selection list, a pager, an unclassified overlay), and its "open the
 * terminal" button now switches THIS tile to its terminal rather than leaving
 * `/sessions` — the same in-place switch the worktree screen's button performs.
 *
 * The terminal surface is the part #2510 had to make usable, and two things
 * stood in the way:
 *
 * - **Width.** A claude / codex frame is 200 columns and a half-width tile's
 *   terminal is ~95 of them at the worktree screen's font (804px at 1920x1080),
 *   so re-wrapping folds every rule and box edge in two. The tile renders
 *   `TerminalDisplay` with {@link SESSION_TILE_TERMINAL_LAYOUT} — the frame
 *   keeps its own columns and scrolls sideways inside the tile, at a compact
 *   font. See that constant.
 * - **History.** The terminal is not a transcript, so History comes back as a
 *   second pane — stacked UNDER the terminal, because the worktree screen's
 *   side-by-side 40% column would leave an ~800px tile a ~480px terminal. Its
 *   visibility is the tile scope of `useHistoryPaneState`
 *   (`commandmate.sessions.tileHistoryVisible`, shown by default), so a tile
 *   and the worktree screen never close each other's History.
 * - **Selection lists** (Issue #3336). The terminal surface mounts
 *   `SelectionListKeys` under the frame, the part every other surface mounts,
 *   so a picker is answerable here without switching back to chat.
 *
 * The surface itself is remembered per worktree — `useSessionTileSurfaceMode`.
 *
 * ## The header is a row, not a wrapper
 *
 * The branch name is a `<Link>`; the CARD is not. Wrapping the card would make
 * every scroll-to-read, every jump-to-latest and every dialog key inside it a
 * navigation away from the screen — which is the one behaviour the Issue names
 * as unacceptable.
 *
 * @module components/sessions/SessionTile
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { History, MessageSquare, TerminalSquare } from 'lucide-react';
import { ChatSurface, type ChatSurfaceLiveState } from '@/components/worktree/ChatSurface';
import { HistoryPane } from '@/components/worktree/HistoryPane';
import { TerminalDisplay } from '@/components/worktree/TerminalDisplay';
import { SessionStartingNotice } from '@/components/worktree/SessionStartingNotice';
import { SelectionListKeys } from '@/components/worktree/SelectionListKeys';
import { isPlanReviewUp, readSelectionListFrame } from '@/lib/session/selection-list-ops';
import { MessageInput } from '@/components/worktree/MessageInput';
import { AutoYesToggle, type AutoYesInstanceState } from '@/components/worktree/AutoYesToggle';
import { StatusDot } from '@/components/ui';
import { useTerminalPanePolling } from '@/hooks/useTerminalPanePolling';
import {
  sessionStartingScopeKey,
  useSessionStartingGate,
} from '@/hooks/useSessionStartingGate';
import { useSplitMessages } from '@/hooks/useSplitMessages';
import {
  usePendingMessages,
  isSendOutcomeUnknown,
  SEND_HELD_BY_GATE,
  type OptimisticSendOptions,
  type PendingConnectivity,
} from '@/hooks/usePendingMessages';
import { useSendRefusalNotice } from '@/hooks/useSendRefusalNotice';
import { useToast } from '@/components/common/Toast';
import { useAttachmentNotReturnedNotice, useResendAnsweredNotice } from '@/hooks/useOptimisticPaneMessages';
import { usePendingConnectivity } from '@/hooks/usePendingConnectivity';
import { readTileAutoYes, tileAutoYesSource, useSessionTileAutoYes } from '@/hooks/useSessionTileAutoYes';
import {
  SESSION_TILE_HISTORY_PANE_STORAGE_KEYS,
  useHistoryPaneState,
} from '@/hooks/useHistoryPaneState';
import { useSessionTileSurfaceMode } from '@/hooks/useSessionTileSurfaceMode';
import { useComposerMaxHeight } from '@/hooks/useComposerHeight';
import { SESSION_TILE_COMPOSER_HEIGHT_SCOPE } from '@/config/composer-height';
import { worktreeApi } from '@/lib/api-client';
import { buildSessionRowHref } from '@/lib/sidebar-utils';
import { formatConfirmedTime } from '@/lib/utils/held-status-time';
import {
  appendToStoredDraft,
  getInstanceDraftKey,
  moveDraft,
  returnRetargetedText,
  type RetargetedText,
} from '@/lib/drafts/message-draft';
import { useOptionalWorktreesCacheContext } from '@/components/providers/WorktreesCacheProvider';
import type { SendTargetChangedRefusal } from '@/components/worktree/send-refusal-notice';
import { deriveCliStatus, isUnclassifiedCliStatus } from '@/types/sidebar';
import {
  UNCLASSIFIED_STATUS_DOT_CLASS,
  UNCLASSIFIED_STATUS_LABEL_KEY,
  resolveUnclassifiedDot,
} from '@/components/sidebar/BranchStatusIndicator';
import {
  agentInstancesFromSelectedAgents,
  getInstanceLabel,
} from '@/lib/cli-tools/types';
import { getClientDefaultSelectedAgents } from '@/config/default-agents';
import {
  TILE_MESSAGES_POLLING_CADENCE,
  TILE_PANE_POLLING_CADENCE,
} from '@/config/pane-polling-cadence';
import {
  SESSION_TILE_TERMINAL_LAYOUT,
  getTerminalDisplayCompaction,
} from '@/config/terminal-display-compaction';
import { shouldDisableAutoFollow } from '@/config/terminal-surface-spec';
import type { AgentInstance } from '@/lib/cli-tools/types';
import { currentWorktreeFetchSeq, isWorktreeFetchedAfter } from '@/hooks/useWorktreesCache';
import type { ChatMessage, Worktree } from '@/types/models';
import type { SurfaceMode } from '@/types/ui-state';

/**
 * The floor under a tile's body — the output surface between the header and the
 * composer (Issue #2512).
 *
 * The tile's height is fixed (`SESSION_TILE_HEIGHT_CLASS`, 35rem = 560px), and
 * the composer below the body is `shrink-0`, so every pixel the composer grows by
 * comes out of the body. The floor is what "the conversation is not crushed"
 * means, and it is chosen so that it never has to hold against the composer.
 *
 * Issue #2598 made the PC composer two rows like the phone's (a toolbar over
 * [textarea][send]), so both layouts now share one budget. Measured in Chromium
 * at 1440x900 (`tests/e2e/sessions-composer-height-2598.spec.ts`; the rows
 * without a measurement are worked from those):
 *
 * | | header | composer | body |
 * |---|---|---|---|
 * | one-line draft (PC, measured; phone) | 55px | 137px (two input rows + the Auto-Yes row) | 368px |
 * | textarea auto-grown to its 160px cap | 55px | 261px | 244px |
 * | PC, height handle at its bound (164px, measured) | 55px | 265px | 240px |
 *
 * 15rem = 240px sits under the worst row, so a draft as long as the composer
 * lets it get still leaves the transcript its floor with the send button on
 * screen. It also equals the two stacked floors below, so the terminal and
 * History always fit inside it.
 *
 * The PC height handle (#2598) is bounded by this same floor
 * ({@link SESSION_TILE_BODY_FLOOR_PX}), which leaves it a 36–164px range: a tile
 * can fix its textarea at a height — one line that scrolls, or anything up to
 * about auto-grow's cap — but not grow it much past that. Raising the range
 * would mean lowering this floor and the two #2510 floors that add up to it, a
 * trade #2598 did not make.
 */
export const SESSION_TILE_BODY_FLOOR_CLASS = 'min-h-[15rem]';

/**
 * {@link SESSION_TILE_BODY_FLOOR_CLASS} in px, for the composer's height handle
 * (Issue #2598): a stored textarea height is drawn no taller than what keeps the
 * body at this floor. Keep the two in sync (15rem at the root's 16px).
 */
export const SESSION_TILE_BODY_FLOOR_PX = 240;

/**
 * The terminal's share of a tile body while History is stacked under it
 * (Issue #2510), and the floor it keeps.
 *
 * 3 : 2 of the body. Measured in a real browser before the composer existed
 * (#2510, 457px of body): 274px of terminal (~16 rows at the compact font) over
 * 183px of History. With the composer (#2512) the same ratio of the desktop's
 * 408px was ~245px over ~163px, and of the two-row composer's 368px (#2598) it
 * is ~221px over ~147px. The floors are what "neither pane is crushed"
 * means if the body gets shorter: together they equal
 * {@link SESSION_TILE_BODY_FLOOR_CLASS}, so they can never push the stack past
 * the body, and on a one-line draft they never bind and the ratio decides.
 */
export const SESSION_TILE_TERMINAL_ROW_CLASS = 'flex-[3_3_0%] min-h-[8.5rem]';

/** History's share and floor under the terminal. See {@link SESSION_TILE_TERMINAL_ROW_CLASS}. */
export const SESSION_TILE_HISTORY_ROW_CLASS = 'flex-[2_2_0%] min-h-[6.5rem]';

/**
 * The selection-list controls' row on the terminal surface (Issue #3336): a
 * 3rem floor (one row of the arrow pad stays on screen) and an 8rem cap, past
 * which the row scrolls instead of taking more of the stack.
 */
export const SESSION_TILE_SELECTION_KEYS_ROW_CLASS = 'min-h-[3rem] max-h-[8rem]';

/**
 * The body's floor while that row is on screen (Issue #3336).
 *
 * The two #2510 floors (8.5rem + 6.5rem) already add up to
 * {@link SESSION_TILE_BODY_FLOOR_CLASS}, so a third row with a floor of its own
 * did not fit: with History stacked and the composer grown to its bound, the
 * body was 15rem and the stack wanted 18rem, and `overflow-hidden` cut History's
 * bottom off. So the floor grows by the row's 3rem while the row is drawn, and
 * the composer's bound (`useComposerMaxHeight`) is measured against that floor —
 * the composer gives the row its height rather than History losing it.
 */
export const SESSION_TILE_BODY_FLOOR_WITH_SELECTION_KEYS_CLASS = 'min-h-[18rem]';

/**
 * The selection-list row while it carries Command Code's plan review
 * (Issue #3999).
 *
 * The 8rem cap above scrolled the arrow pad and the plan review's controls
 * together, so Approve sat below the fold of a 128px box. On a plan review the
 * row is not capped: it is a flex column whose buttons keep their height and
 * whose comment editor / refusal yield (`PlanReviewControls` bounds both), and
 * it is the terminal and History rows that give way — they drop their #2510
 * floors for as long as the review is up
 * ({@link SESSION_TILE_TERMINAL_ROW_YIELDING_CLASS}).
 * The body's 18rem floor and the composer's bound are unchanged.
 */
export const SESSION_TILE_PLAN_REVIEW_ROW_CLASS = 'flex min-h-0 flex-col overflow-y-auto';

/**
 * {@link SESSION_TILE_TERMINAL_ROW_CLASS} / {@link SESSION_TILE_HISTORY_ROW_CLASS}
 * while a plan review is up: the same 3 : 2 shares, no floor.
 */
export const SESSION_TILE_TERMINAL_ROW_YIELDING_CLASS = 'flex-[3_3_0%] min-h-0';
export const SESSION_TILE_HISTORY_ROW_YIELDING_CLASS = 'flex-[2_2_0%] min-h-0';

/** {@link SESSION_TILE_BODY_FLOOR_WITH_SELECTION_KEYS_CLASS} in px (18rem at 16px). */
export const SESSION_TILE_BODY_FLOOR_WITH_SELECTION_KEYS_PX = 288;

/**
 * The body's floor for this frame: the class the body is drawn with and the px
 * the composer's bound is measured against, always the same pair (Issue #3336).
 */
export function sessionTileBodyFloor(selectionKeysVisible: boolean): {
  className: string;
  px: number;
} {
  return selectionKeysVisible
    ? {
        className: SESSION_TILE_BODY_FLOOR_WITH_SELECTION_KEYS_CLASS,
        px: SESSION_TILE_BODY_FLOOR_WITH_SELECTION_KEYS_PX,
      }
    : { className: SESSION_TILE_BODY_FLOOR_CLASS, px: SESSION_TILE_BODY_FLOOR_PX };
}

/** DOM id of one tile's stacked History region — the header toggle's `aria-controls`. */
export function sessionTileHistoryRegionId(worktreeId: string): string {
  return `session-tile-history-${worktreeId}`;
}

/**
 * The surface segments in render order. i18n KEYS (in the `worktree` namespace)
 * rather than labels, and the same keys the worktree screen's split header
 * uses, so the two controls cannot name one surface two ways.
 */
const TILE_SURFACE_SEGMENTS: readonly {
  mode: SurfaceMode;
  labelKey: string;
  icon: typeof TerminalSquare;
}[] = [
  { mode: 'chat', labelKey: 'surfaceMode.showChat', icon: MessageSquare },
  { mode: 'terminal', labelKey: 'surfaceMode.showTerminal', icon: TerminalSquare },
] as const;

/** Shared look of the header's icon buttons; `active` is the pressed state. */
function headerIconButtonClass(active: boolean): string {
  return `flex h-7 w-7 shrink-0 items-center justify-center rounded transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
    active
      ? 'bg-accent-500/15 text-accent-600 dark:text-accent-400'
      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
  }`;
}

/** A tile has no file panel to open a path in; see the History pane below. */
const noopFilePathClick = (): void => {};

/**
 * The transcript a tile shows for one instance (Issue #2512).
 *
 * `useSplitMessages` is already scoped to the instance; the pending bubbles are
 * not, because `usePendingMessages` lives at the tile and outlives an instance
 * switch. A bubble keeps the target it was sent to (`MessageInput` names a
 * non-primary instance, and leaves the primary to its tool id), so one sent to
 * another instance of this worktree is held back here instead of reading as a
 * message this instance was sent — and retried from there, to the wrong pane.
 * It is still in the hook, and reappears when the tile is switched back.
 */
export function messagesForTileInstance(
  messages: ChatMessage[],
  instanceId: string,
): ChatMessage[] {
  const foreign = (message: ChatMessage) =>
    message.optimisticState !== undefined &&
    (message.instanceId ?? message.cliToolId) !== instanceId;
  return messages.some(foreign) ? messages.filter((message) => !foreign(message)) : messages;
}

export interface SessionTileProps {
  /**
   * The list-cache row this tile is showing.
   *
   * The whole row rather than a bare `worktreeId`, because the header needs the
   * repository name, the branch and the per-instance status that `/api/worktrees`
   * already returned to the page — re-fetching any of it per tile would be a
   * second source for values the page is holding one poll of. Since #2512 the
   * row also carries the Auto-Yes state (`autoYesByInstance`).
   */
  worktree: Worktree;
  /**
   * Whether this tile is on screen. `false` suspends BOTH network hooks and
   * unmounts the composer; see `useInViewport` for why a tile is quieted rather
   * than unmounted.
   */
  enabled: boolean;
  /**
   * The connection verdict the composer's pending layer parks sends on
   * (Issue #2512) — `usePendingConnectivity`'s shape.
   *
   * `SessionTileGrid` passes one value to every tile: each `useConnectivity`
   * probes the server on its own clock while the connection is degraded, and a
   * wall of twenty tiles must not be twenty probes. Omitted, the tile reads its
   * own verdict, so a tile mounted outside the grid is never left unwired.
   */
  connectivity?: PendingConnectivity;
  /**
   * Issue #4389: when the page filters by role, the instances that matched (roster
   * order). The instance switch offers only these, the first one is shown first,
   * a single one hides the switch, and an instance that drops out moves the tile
   * to the first match. Omitted, the whole roster (unchanged).
   */
  instanceIds?: readonly string[];
  className?: string;
}

/**
 * The roster this tile can switch between.
 *
 * `agentInstances` when the worktree has one, otherwise the primary-instance
 * projection of `selectedAgents` — the same two-step fallback
 * `useWorktreeDetailController` performs, so a tile and the worktree screen
 * never disagree about which agents a worktree has.
 */
function resolveInstances(worktree: Worktree): AgentInstance[] {
  if (worktree.agentInstances && worktree.agentInstances.length > 0) {
    return worktree.agentInstances;
  }
  return agentInstancesFromSelectedAgents(
    worktree.selectedAgents ?? getClientDefaultSelectedAgents(),
  );
}

export const SessionTile = memo(function SessionTile(props: SessionTileProps) {
  // Two components rather than a conditional hook: which one renders never
  // changes for a mounted tile (the grid always passes a verdict).
  return props.connectivity ? (
    <SessionTileCard {...props} connectivity={props.connectivity} />
  ) : (
    <SessionTileWithOwnConnectivity {...props} />
  );
});

/** A tile mounted without a verdict reads its own. See {@link SessionTileProps.connectivity}. */
function SessionTileWithOwnConnectivity(props: SessionTileProps) {
  const connectivity = usePendingConnectivity();
  return <SessionTileCard {...props} connectivity={connectivity} />;
}

/**
 * The roster narrowed to `instanceIds` (Issue #4389), in the roster's order. Ids not in
 * the roster are ignored; if none is left, the whole roster is kept (the page
 * only passes ids it resolved from the same roster).
 */
export function selectTileInstances(
  instances: readonly AgentInstance[],
  instanceIds: readonly string[] | undefined,
): AgentInstance[] {
  if (!instanceIds) return [...instances];
  const wanted = new Set(instanceIds);
  const narrowed = instances.filter((instance) => wanted.has(instance.id));
  return narrowed.length > 0 ? narrowed : [...instances];
}

/**
 * Issue #4606 (O-1): a target the send fence just said changed (409 `SEND_TARGET_CHANGED`
 * `not_sent`), held by the tile until its roster is read again — r3 (P1-3, INV-P): `fetchSeq` is the
 * number of the last roster fetch begun when it was taken; only a fetch begun after it counts.
 */
interface StaleTargetHold {
  instanceId: string;
  cliToolId: string;
  fetchSeq: number;
}

/**
 * Issue #4606 (S-1, N-3), r3 (P1-3): the holds left for the render of `worktree`, decided in the render
 * (never by `refresh()` settling). A hold goes only in a render of an object a roster fetch begun after
 * the hold adopted — it succeeded (`isWorktreeFetchedAfter`); the tile then shows the roster as it is
 * (the fence answers again if the target still changed). Another object — a fetch begun before the
 * 409 landing late, a copy a status notification made, the same object again — keeps it: a count of
 * objects is not a fetch.
 */
export function nextStaleTargetHolds(holds: readonly StaleTargetHold[], worktree: Worktree): StaleTargetHold[] {
  return holds.filter((hold) => !isWorktreeFetchedAfter(worktree, hold.fetchSeq));
}

function SessionTileCard({
  worktree,
  enabled,
  connectivity,
  instanceIds,
  className = '',
}: SessionTileProps & { connectivity: PendingConnectivity }) {
  const t = useTranslations('common');
  const tWorktree = useTranslations('worktree');

  // Keyed by content: the page builds a fresh array on every filter pass.
  const instanceIdsKey = instanceIds ? instanceIds.join('\u0000') : null;
  const instances = useMemo(
    () =>
      selectTileInstances(
        resolveInstances(worktree),
        instanceIdsKey === null ? undefined : instanceIdsKey.split('\u0000'),
      ),
    [worktree, instanceIdsKey],
  );
  // Which instance this tile is showing. Held as an id and re-resolved against
  // the roster on every render, so a roster that changes under the tile (an
  // instance removed elsewhere) falls back to the first entry instead of
  // pointing the poller at a session that is no longer declared.
  const [requestedInstanceId, setRequestedInstanceId] = useState<string | null>(null);
  const activeInstance =
    instances.find((instance) => instance.id === requestedInstanceId) ?? instances[0];

  const instanceId = activeInstance?.id;
  // Issue #4389: under a role filter the heading link opens the first matching instance, built by
  // the same function the list row uses; with no filter it is the plain worktree link.
  const headerHref =
    instanceIds && instanceIds.length > 0
      ? buildSessionRowHref({ worktreeId: worktree.id, instanceId: instanceIds[0] })
      : `/worktrees/${worktree.id}`;
  const cliToolId = activeInstance?.cliTool ?? 'claude';
  // The id `/send`, the poller and the Auto-Yes map resolve an omitted instance
  // to: the primary is named by its tool.
  const resolvedInstanceId = instanceId ?? cliToolId;

  // Issue #4606 (O-1, 設計書 §3.6): the targets the fence just said changed, held until the roster is
  // read again; while the To is one of them nothing is sent from this tile. Decided in the render, so
  // the To, the roster and the hold change in the same render (no window).
  const worktreesCache = useOptionalWorktreesCacheContext();
  const worktreesCacheRef = useRef(worktreesCache);
  worktreesCacheRef.current = worktreesCache;
  const [staleHolds, setStaleHolds] = useState<StaleTargetHold[]>([]);
  const fullRoster = useMemo(() => resolveInstances(worktree), [worktree]);
  const keptHolds = staleHolds.length === 0 ? staleHolds : nextStaleTargetHolds(staleHolds, worktree);
  if (keptHolds.length !== staleHolds.length) {
    setStaleHolds(keptHolds);
  }
  const sendHeld = keptHolds.some((hold) => hold.instanceId === resolvedInstanceId && hold.cliToolId === cliToolId);
  // Issue #4604＋#4606 r3c: the holds now, for the tile's one gate (`sendThroughStaleTargetGate`).
  // r4d (INV-P2): the ref is the first value — a 409 adds to it (or raises its count), the roster's
  // decision takes from it; a render only lets holds go, never puts its list from state over it.
  const staleHoldsRef = useRef(keptHolds);
  if (staleHoldsRef.current.length > 0) {
    staleHoldsRef.current = nextStaleTargetHolds(staleHoldsRef.current, worktree);
  }
  // r4 (INV-P2): whether a To is held, read when it is asked (the tile's record, at once after a 409) —
  // the tile's gate and the composer's gate (its awaited send, the brief's choice) ask the same.
  const isSendHeld = useCallback(
    (to: { instanceId: string; cliToolId: string }) =>
      staleHoldsRef.current.some((hold) => hold.instanceId === to.instanceId && hold.cliToolId === to.cliToolId),
    [],
  );
  const holdStaleTarget = useCallback((refusal: SendTargetChangedRefusal) => {
    const target = refusal.target;
    // The roster's reasons only (the instance went, its tool changed): a roster read again settles them.
    if (refusal.sendOutcome !== 'not_sent' || target === null) return;
    if (refusal.reason !== 'target-gone' && refusal.reason !== 'tool-changed') return;
    const hold = { instanceId: target.instanceId, cliToolId: target.cliToolId, fetchSeq: currentWorktreeFetchSeq() };
    // r4 (P1-3): a hold of the same pair already there counts from this latest refusal — a fetch begun
    // before it (even one adopted and not yet rendered) does not let it go.
    const withHold = (list: StaleTargetHold[]): StaleTargetHold[] => {
      const same = list.find((h) => h.instanceId === target.instanceId && h.cliToolId === target.cliToolId);
      if (!same) return [...list, hold];
      if (same.fetchSeq >= hold.fetchSeq) return list;
      return list.map((h) => (h === same ? hold : h));
    };
    // r3c: the gate sees it at once (before the render that shows it).
    staleHoldsRef.current = withHold(staleHoldsRef.current);
    setStaleHolds((prev) => withHold(prev));
    // Read the roster again now (no provider — the tile alone: the next roster lets the hold go).
    void worktreesCacheRef.current?.refresh().catch(() => undefined);
  }, []);

  // Issue #2510: which surface, and — for the terminal — whether History is
  // stacked under it. The History toggle is the TILE scope, never the worktree
  // screen's; see the module comment.
  const { surfaceMode, setSurfaceMode } = useSessionTileSurfaceMode(worktree.id);
  const { visible: historyVisible, toggle: toggleHistory } = useHistoryPaneState(
    SESSION_TILE_HISTORY_PANE_STORAGE_KEYS,
  );
  const isTerminalSurface = surfaceMode === 'terminal';
  const showStackedHistory = isTerminalSurface && historyVisible;

  // Issue #2598: the composer's height handle, bounded by what the body can give
  // up above its floor. Elements in state because the composer mounts only
  // while the tile is on screen. The bound itself is measured below, once the
  // floor is known (Issue #3336).
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  const [composerEl, setComposerEl] = useState<HTMLDivElement | null>(null);

  // Issue #2511: the tile profile, not the worktree screen's. A tile is one of
  // up to twenty live panes on one screen, and the profile is what keeps that
  // affordable — measured at 2.0 req/s and 2.5 MB/s for twenty idle tiles,
  // against 11.3 req/s and 18.6 MB/s under the worktree screen's cadence. The
  // worktree screen keeps its own numbers precisely because they are not shared.
  // See `config/pane-polling-cadence` and `docs/design/sessions-tile-polling-2511.md`.
  const { terminal, prompt, refresh, setAutoScroll } = useTerminalPanePolling({
    worktreeId: worktree.id,
    cliToolId,
    instanceId,
    enabled,
    cadence: TILE_PANE_POLLING_CADENCE,
  });

  // Issue #2510: the transcript is only on screen in chat, or under the
  // terminal while History is open. A terminal tile with History closed has no
  // reader for `/messages`, so it does not poll it — the same "nothing unseen
  // costs anything" rule `enabled` applies to an offscreen tile, and the same
  // #2511 cadence whenever it does run. Re-enabling fetches at once.
  //
  // Issue #2512: a send from that tile still reconciles. `refresh` fetches
  // whether or not the poll is enabled, and it is what `usePendingMessages`
  // calls once `/send` has answered.
  const {
    messages: serverMessages,
    isLoading,
    refresh: refreshMessages,
  } = useSplitMessages({
    worktreeId: worktree.id,
    cliToolId,
    instanceId,
    enabled: enabled && (!isTerminalSurface || historyVisible),
    cadence: TILE_MESSAGES_POLLING_CADENCE,
  });

  // Issue #2512: the worktree screen's optimistic layer, wired the way
  // `TerminalSplitPaneContent` wires it — same send, same refetch, and the
  // connection verdict so a send from a dead network is parked, not failed.
  //
  // Issue #4419: a failed send's error remembers the instance it was sent to, so
  // text handed back by a late answer (a 409 role refusal after the tile switched
  // instance) goes to that instance's draft, not to the one on screen.
  const sendTargetsRef = useRef(new WeakMap<object, string>());
  // Issue #4604＋#4606 r3c (INV-P): the tile's one gate — every `POST /send` of the tile's pending layer
  // (a new send, the history's [retry], the automatic resend of a parked row) leaves only here. While
  // the To is a held pair (until a roster fetch that succeeded after the hold) nothing leaves: it
  // answers "not sent" (`SEND_HELD_BY_GATE`) and the row stays, waiting, for a retry after the fetch.
  const sendThroughStaleTargetGate = useCallback(
    async (content: string, options: OptimisticSendOptions) => {
      if (isSendHeld({ instanceId: options.instanceId ?? options.cliToolId, cliToolId: options.cliToolId })) {
        return SEND_HELD_BY_GATE;
      }
      try {
        return await worktreeApi.sendMessage(worktree.id, content, options);
      } catch (error) {
        if (error !== null && typeof error === 'object') {
          sendTargetsRef.current.set(error, options.instanceId ?? options.cliToolId);
        }
        throw error;
      }
    },
    [worktree.id, isSendHeld],
  );
  // Text headed for the composer: a discarded send (so it can be edited and
  // sent again), a send refused because of its role (Issue #4385) or a previous
  // prompt picked from the transcript. Consumed by `MessageInput`, which appends
  // rather than overwrites a draft. Issue #4419: tagged with the instance it is
  // for; the composer takes it only while that instance is on screen.
  const [composerInsert, setComposerInsert] = useState<{ text: string; target: string } | null>(null);
  const shownInstanceRef = useRef(resolvedInstanceId);
  shownInstanceRef.current = resolvedInstanceId;
  // Issue #4606 (Q2, 設計書 §3.6): the instance shown left the roster and the tile fell back to another —
  // its draft (text and tags) moves to the fallback's draft (the marks first, the text after what is
  // there; the composers showing it hear it). A switch by the person moves nothing (the instance is
  // still on the roster).
  // r3 (P1-6): after the composer's waiting save — a passive effect of the tile runs after its child's
  // (the composer's restore writes the previous draft's waiting save, then its marks are written back),
  // so the latest text and marks are what moves; the fallback's composer, already restored, hears the
  // moved text. A text that cannot be moved stays under its key, and a toast says so.
  const previousShownRef = useRef(resolvedInstanceId);
  const { showToast: showTileToast } = useToast();
  // r4 (P1-6): the drafts whose waiting save the composer could not write at this switch — their stored
  // text is an older one, so they are not moved (they stay under their key, and it is said).
  const unsavedDraftsRef = useRef(new Set<string>());
  const notePreviousDraftSaved = useCallback((key: string, written: boolean) => {
    if (written) unsavedDraftsRef.current.delete(key);
    else unsavedDraftsRef.current.add(key);
  }, []);
  useEffect(() => {
    const previous = previousShownRef.current;
    previousShownRef.current = resolvedInstanceId;
    const unsaved = unsavedDraftsRef.current;
    unsavedDraftsRef.current = new Set();
    if (previous === resolvedInstanceId || fullRoster.some((instance) => instance.id === previous)) return;
    const from = getInstanceDraftKey(worktree.id, previous);
    if (unsaved.has(from)) {
      showTileToast(tWorktree('composer.draftNotMoved'), 'warning');
      return;
    }
    const moved = moveDraft(from, getInstanceDraftKey(worktree.id, resolvedInstanceId));
    if (moved === 'failed') showTileToast(tWorktree('composer.draftNotMoved'), 'warning');
  // `showTileToast` / `tWorktree` are read when it moves only (a new toast surface is not a move).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedInstanceId, fullRoster, worktree.id]);
  const insertIntoComposer = useCallback(
    (text: string, target: string = shownInstanceRef.current) => {
      if (target === shownInstanceRef.current) {
        setComposerInsert({ text, target });
      } else {
        appendToStoredDraft(getInstanceDraftKey(worktree.id, target), text);
      }
    },
    [worktree.id],
  );
  // A previous prompt picked from the transcript: the transcript is the shown instance's.
  const insertIntoShownComposer = useCallback(
    (content: string) => insertIntoComposer(content),
    [insertIntoComposer],
  );
  // Issue #4385: the worktree screen's handling of a send refused because of its
  // role — the app's toast says why, the failed row carries the reason, and the
  // text goes back to the composer — of the instance it was sent to (Issue #4419:
  // `usePendingMessages` reads the refusal and hands the text back in one
  // synchronous step, so the target read here is that send's).
  const refusedTargetRef = useRef<string | undefined>(undefined);
  const attachmentNotReturnedNotice = useAttachmentNotReturnedNotice();
  // Issue #4962: what a resend found about its earlier send — the worktree screen's words.
  const resendAnsweredNotice = useResendAnsweredNotice();
  // Issue #4535 (段 2 §3.2, S2-Q5 (b)): a send the fence stopped (409 `SEND_TARGET_CHANGED`
  // `not_sent`) hands its text to the composer on screen instead — its original instance may be
  // gone from the roster, so its draft would be out of sight — and the composer asks before sending
  // it while its To is not the original target. r7 (INV-V2a): into the shown instance's draft, with
  // its tag (never through the plain insert).
  const returnRetargeted = useCallback(
    (returned: RetargetedText) =>
      returnRetargetedText(getInstanceDraftKey(worktree.id, shownInstanceRef.current), returned),
    [worktree.id],
  );
  const roleRefusalNotice = useSendRefusalNotice(
    useCallback((content: string) => insertIntoComposer(content, refusedTargetRef.current), [insertIntoComposer]),
    returnRetargeted,
  );
  // Issue #4606: the optimistic road's fence answer holds its original target too.
  const readTargetChangedAndHold = useCallback(
    (error: unknown) => {
      const refusal = roleRefusalNotice.readTargetChanged(error);
      if (refusal !== null) holdStaleTarget(refusal);
      return refusal;
    },
    [roleRefusalNotice, holdStaleTarget],
  );
  const readRoleRefusal = useCallback(
    (error: unknown) => {
      refusedTargetRef.current =
        error !== null && typeof error === 'object' ? sendTargetsRef.current.get(error) : undefined;
      return roleRefusalNotice.readRoleRefusal(error);
    },
    [roleRefusalNotice],
  );
  const {
    messages: mergedMessages,
    sendOptimistic,
    retry: retryPending,
    discard: discardPending,
  } = usePendingMessages({
    worktreeId: worktree.id,
    serverMessages,
    sendFn: sendThroughStaleTargetGate,
    onSent: refreshMessages,
    connectivity,
    readRoleRefusal,
    onRoleRefused: roleRefusalNotice.onRoleRefused,
    readTargetChanged: readTargetChangedAndHold,
    onTargetChanged: roleRefusalNotice.onTargetChanged,
    onTargetChangedDiscard: roleRefusalNotice.onTargetChangedDiscard,
    // Issue #4503: the worktree screen's wiring (`useOptimisticPaneMessages`) — an unknown outcome
    // is not a failure, and a clock that runs out in flight waits for the answer.
    isOutcomeUnknown: isSendOutcomeUnknown,
    holdInFlightOnTimeout: true,
    // Issue #4417: a refused new send's image does not go back with its text — say so.
    onAttachmentNotReturned: attachmentNotReturnedNotice,
    onResendAnswered: resendAnsweredNotice,
  });
  const messages = useMemo(
    () => messagesForTileInstance(mergedMessages, resolvedInstanceId),
    [mergedMessages, resolvedInstanceId],
  );

  const clearComposerInsert = useCallback(() => setComposerInsert(null), []);
  const handleDiscardPending = useCallback(
    (tempId: string) => {
      const content = discardPending(tempId);
      if (content) insertIntoComposer(content);
    },
    [discardPending, insertIntoComposer],
  );
  const handleMessageSent = useCallback(() => {
    // The pane, not the transcript: `usePendingMessages` refetches that itself
    // once the send lands. This is what shows the agent picking the message up.
    void refresh();
  }, [refresh]);

  const autoYes = useSessionTileAutoYes({
    worktree,
    cliToolId,
    instanceId: resolvedInstanceId,
  });
  // Issue #4481: the row's Auto-Yes state of every instance, for the toggle —
  // the tile switches instances in place, and a change of one not shown (CLI,
  // API, another tab) drops its refusal. Read as the hook reads the row.
  const instanceAutoYes = useMemo(() => {
    const out: Record<string, AutoYesInstanceState> = {};
    // Issue #4481 (iii): a list read brings a new map (a copied row keeps it).
    const readToken = tileAutoYesSource(worktree);
    for (const inst of instances) {
      const s = readTileAutoYes(worktree, inst.id);
      out[inst.id] = { cliToolId: inst.cliTool, enabled: s.enabled, expiresAt: s.enabled ? s.expiresAt : null, readToken };
    }
    return out;
  }, [instances, worktree]);

  // The same projection MobileTerminalTab builds, field for field: these are the
  // flags ChatSurface gates the in-flight bubble, the "session ended" label and
  // the dialog card on, and copying a subset is how two surfaces come to read
  // one pane differently.
  const live: ChatSurfaceLiveState = useMemo(
    () => ({
      isRunning: terminal.isRunning,
      attaching: terminal.attaching,
      sessionStatus: terminal.sessionStatus,
      isThinking: terminal.isThinking,
      isPromptWaiting: prompt.visible,
      promptData: prompt.data,
      isSelectionListActive: terminal.isSelectionListActive,
      isPagerActive: terminal.isPagerActive,
      isDismissablePanelActive: terminal.isDismissablePanelActive,
      isUnclassifiedActive: terminal.isUnclassifiedActive,
      // Issue #3179: the chat surface's starting strip.
      startingSince: terminal.startingSince,
    }),
    [
      terminal.isRunning,
      terminal.attaching,
      terminal.sessionStatus,
      terminal.isThinking,
      terminal.isSelectionListActive,
      terminal.isPagerActive,
      terminal.isDismissablePanelActive,
      terminal.isUnclassifiedActive,
      terminal.startingSince,
      prompt.visible,
      prompt.data,
    ],
  );

  // Issue #3179: the agent is still launching — the tile's terminal gives way
  // to "<agent> を起動中…" and the composer's stop / mode controls stay down.
  const startingGate = useSessionStartingGate(
    sessionStartingScopeKey(worktree.id, resolvedInstanceId),
    terminal.startingSince,
  );

  // Issue #3336: the selection-list controls under the terminal, and the body
  // floor that makes room for them — see sessionTileBodyFloor.
  const showSelectionKeys =
    enabled && isTerminalSurface && terminal.isSelectionListActive && !startingGate.starting;
  const bodyFloor = sessionTileBodyFloor(showSelectionKeys);
  // Issue #3999: the tile's own frame is a plan review — the frame its
  // selection-list row / chat card draws the controls from. The composer reads
  // it to stop a send the server would refuse, on either surface.
  const planReviewActive = useMemo(
    () =>
      enabled &&
      !startingGate.starting &&
      isPlanReviewUp({
        isSelectionListActive: terminal.isSelectionListActive,
        isPagerActive: terminal.isPagerActive,
        reading: readSelectionListFrame(terminal.isSelectionListActive ? terminal.output : null),
        cliToolId,
      }),
    [
      enabled,
      startingGate.starting,
      terminal.isSelectionListActive,
      terminal.isPagerActive,
      terminal.output,
      cliToolId,
    ],
  );
  const planReviewRow = showSelectionKeys && planReviewActive;
  const composerMaxHeight = useComposerMaxHeight(bodyEl, composerEl, bodyFloor.px);

  // Issue #2510: ChatSurface's banner offers a way out to the terminal. Phase 1
  // had no terminal here and navigated to the worktree screen; the tile now has
  // one, so the banner switches the tile in place like the header segments do.
  const handleSurfaceModeChange = useCallback(
    (mode: SurfaceMode) => setSurfaceMode(mode),
    [setSurfaceMode],
  );

  // Issue #4503: a send whose outcome is unknown is checked on the tile's terminal.
  const showTerminalSurface = useCallback(() => setSurfaceMode('terminal'), [setSurfaceMode]);

  const chatHistory = useMemo(
    () => ({
      isLoading,
      onRetryPending: retryPending,
      onDiscardPending: handleDiscardPending,
      onInsertToMessage: insertIntoShownComposer,
    }),
    [isLoading, retryPending, handleDiscardPending, insertIntoShownComposer],
  );

  // The same per-tool display policy both worktree-screen surfaces read, so one
  // session's frame is compacted identically wherever it is watched.
  const { compactTuiLayoutPadding, preservePaintedPanelRows } = useMemo(
    () => getTerminalDisplayCompaction(cliToolId),
    [cliToolId],
  );
  // Issue #4703 (K13): auto-follow is the same per-tool surface decision, read
  // from one table so a new tool cannot fall through to "no" silently.
  const disableAutoFollow = shouldDisableAutoFollow(cliToolId);
  const historyRegionId = sessionTileHistoryRegionId(worktree.id);

  const handleInstanceChange = useCallback((event: React.ChangeEvent<HTMLSelectElement>) => {
    setRequestedInstanceId(event.target.value);
  }, []);

  const branchLabel = worktree.branch ?? worktree.name;
  const repositoryLabel = worktree.repositoryDisplayName ?? worktree.repositoryName;
  const statusEntry = instanceId ? worktree.sessionStatusByInstance?.[instanceId] : undefined;
  const status = deriveCliStatus(statusEntry);
  // Issue #2775: a `ready` no rule actually read is drawn as "cannot tell" —
  // the same ring and word as the sidebar, header and split title bar.
  const statusUnclassified = resolveUnclassifiedDot(status, isUnclassifiedCliStatus(statusEntry));
  const statusLabel = t(statusUnclassified ? UNCLASSIFIED_STATUS_LABEL_KEY : `status.${status}`);
  // Issue #5027: this status is the last confirmed one; null when it was just read.
  const heldTime =
    statusEntry?.heldSince === undefined
      ? null
      : t('heldStatus.short', { time: formatConfirmedTime(statusEntry.heldSince) });

  return (
    <section
      className={`flex h-full min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-surface shadow-sm ${className}`}
      data-testid={`session-tile-${worktree.id}`}
      data-enabled={enabled ? 'true' : 'false'}
      aria-label={t('sessions.tileAriaLabel', { branch: branchLabel })}
    >
      {/* Header. Its own row rather than a wrapping <Link>: see the module comment. */}
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <StatusDot
          status={status}
          size="sm"
          label={heldTime ? `${statusLabel} (${heldTime}) · ${t('heldStatus.long')}` : statusLabel}
          className={statusUnclassified ? UNCLASSIFIED_STATUS_DOT_CLASS : undefined}
          data-unclassified={statusUnclassified ? 'true' : undefined}
        />
        <div className="min-w-0 flex-1">
          {/* Issue #5027: the time shares the repository's line, so the select
              and the buttons keep their place and the header its height. A
              line under 110px would cut the time, and a cut time misreads, so
              there it is left to the dot's label. */}
          {heldTime ? (
            <div className="@container flex items-baseline gap-1.5 text-xs text-muted-foreground">
              <span
                aria-hidden="true"
                className="hidden shrink-0 whitespace-nowrap text-[10px] tabular-nums @min-[110px]:inline"
              >
                {heldTime}
              </span>
              <span className="min-w-0 truncate">{repositoryLabel}</span>
            </div>
          ) : (
            <div className="truncate text-xs text-muted-foreground">{repositoryLabel}</div>
          )}
          <Link
            href={headerHref}
            className="block truncate text-sm font-medium text-foreground underline-offset-2 hover:text-accent-600 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:text-accent-400"
            data-testid={`session-tile-branch-${worktree.id}`}
            title={branchLabel}
          >
            {branchLabel}
          </Link>
        </div>
        {instances.length > 1 && (
          <select
            value={activeInstance?.id ?? ''}
            onChange={handleInstanceChange}
            className="max-w-[9rem] shrink-0 rounded-md border border-border bg-surface px-2 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            data-testid={`session-tile-instance-${worktree.id}`}
            aria-label={t('sessions.tileInstanceAriaLabel')}
          >
            {instances.map((instance) => (
              <option key={instance.id} value={instance.id}>
                {getInstanceLabel(instance)}
              </option>
            ))}
          </select>
        )}
        {/* Issue #2510: History under the terminal. Only offered on the terminal
            surface — on chat the surface IS the transcript. */}
        {isTerminalSurface && (
          <button
            type="button"
            onClick={toggleHistory}
            aria-pressed={historyVisible}
            aria-expanded={historyVisible}
            aria-controls={historyRegionId}
            aria-label={
              historyVisible ? tWorktree('terminal.hideHistory') : tWorktree('terminal.showHistory')
            }
            title={
              historyVisible ? tWorktree('terminal.hideHistory') : tWorktree('terminal.showHistory')
            }
            className={headerIconButtonClass(historyVisible)}
            data-testid={`session-tile-history-toggle-${worktree.id}`}
          >
            <History size={14} aria-hidden="true" />
          </button>
        )}
        {/* Issue #2510: the surface segments. */}
        <div
          role="group"
          aria-label={tWorktree('surfaceMode.groupLabelMobile')}
          className="flex shrink-0 items-center gap-0.5 rounded-md border border-border p-0.5"
          data-testid={`session-tile-surface-mode-${worktree.id}`}
        >
          {TILE_SURFACE_SEGMENTS.map(({ mode, labelKey, icon: Icon }) => {
            const active = surfaceMode === mode;
            const label = tWorktree(labelKey);
            return (
              <button
                key={mode}
                type="button"
                onClick={() => setSurfaceMode(mode)}
                aria-pressed={active}
                aria-label={label}
                title={label}
                className={headerIconButtonClass(active)}
                data-testid={`session-tile-surface-${mode}-${worktree.id}`}
              >
                <Icon size={14} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </header>

      {/* Body. Nothing is rendered while the tile is off screen — the hooks above
          are already suspended, so a mounted ChatSurface would only be an empty
          transcript plus its own `/api/relays` poll.
          Issue #2512: `overflow-hidden` and the floor, because the composer
          below takes its height out of this box — see
          SESSION_TILE_BODY_FLOOR_CLASS. */}
      <div
        ref={setBodyEl}
        className={`min-w-0 flex-1 overflow-hidden ${bodyFloor.className}`}
        data-testid={`session-tile-body-${worktree.id}`}
      >
        {enabled && isTerminalSurface ? (
          // Issue #2510: terminal on top, History stacked under it. Both rows
          // clip (`overflow-hidden`, `min-w-0`) so the frame's sideways scroll
          // stays inside `TerminalDisplay`'s own log and never widens the tile,
          // the grid cell or the page.
          <div
            className="flex h-full min-h-0 min-w-0 flex-col"
            data-testid={`session-tile-terminal-stack-${worktree.id}`}
          >
            <div
              className={`relative min-w-0 overflow-hidden ${
                showStackedHistory
                  ? planReviewRow
                    ? SESSION_TILE_TERMINAL_ROW_YIELDING_CLASS
                    : SESSION_TILE_TERMINAL_ROW_CLASS
                  : 'min-h-0 flex-1'
              }`}
              data-testid={`session-tile-terminal-${worktree.id}`}
            >
              {startingGate.noticeVisible && startingGate.startingSince !== null ? (
                <SessionStartingNotice
                  cliToolId={cliToolId}
                  startingSince={startingGate.startingSince}
                  onShowTerminal={startingGate.revealTerminal}
                />
              ) : (
                <TerminalDisplay
                  output={terminal.output}
                  isActive={terminal.isRunning}
                  attaching={terminal.attaching}
                  isThinking={terminal.isThinking}
                  autoScroll={terminal.autoScroll}
                  onScrollChange={setAutoScroll}
                  disableAutoFollow={disableAutoFollow}
                  compactTuiLayoutPadding={compactTuiLayoutPadding}
                  preservePaintedPanelRows={preservePaintedPanelRows}
                  wrapMode={SESSION_TILE_TERMINAL_LAYOUT.wrapMode}
                  density={SESSION_TILE_TERMINAL_LAYOUT.density}
                />
              )}
            </div>
            {/* Issue #3336: the same part the PC split's footer mounts, on the
                tile's terminal surface. Before it, a selection list could only
                be driven from the chat card (#3305 gave the other two terminal
                surfaces the part and left the tile out). Handed the frame the
                tile is drawing, so what it offers — arrows, number keys,
                claude's "this session only" / "set as default" — is
                `resolveSelectionListOps`' decision, exactly as on PC. The row
                scrolls inside its cap, and the body's floor grows by its 3rem
                floor while it is drawn (sessionTileBodyFloor). */}
            {showSelectionKeys ? (
              <div
                className={`min-w-0 border-t border-border p-2 ${
                  planReviewRow
                    ? SESSION_TILE_PLAN_REVIEW_ROW_CLASS
                    : `shrink overflow-y-auto ${SESSION_TILE_SELECTION_KEYS_ROW_CLASS}`
                }`}
                data-testid={`session-tile-selection-keys-${worktree.id}`}
              >
                <SelectionListKeys
                  worktreeId={worktree.id}
                  cliToolId={cliToolId}
                  instanceId={resolvedInstanceId}
                  onKeysSent={refresh}
                  frame={terminal.output}
                  surface="terminal"
                  showPagerKeys={terminal.isPagerActive}
                  compact
                />
              </div>
            ) : null}
            {showStackedHistory && (
              <div
                id={historyRegionId}
                className={`min-w-0 overflow-hidden border-t border-border ${
                  planReviewRow ? SESSION_TILE_HISTORY_ROW_YIELDING_CLASS : SESSION_TILE_HISTORY_ROW_CLASS
                }`}
                data-testid={`session-tile-history-${worktree.id}`}
              >
                {/* No `onCollapse`: its arrow points at a column to the left,
                    and the header toggle already owns this region. No file
                    panel either, so a path in a body opens nothing — the chat
                    surface in a tile behaves the same way. */}
                <HistoryPane
                  messages={messages}
                  worktreeId={worktree.id}
                  worktreePath={worktree.path}
                  cliToolId={cliToolId}
                  isLoading={isLoading}
                  onFilePathClick={noopFilePathClick}
                  onInsertToMessage={insertIntoShownComposer}
                  onRetryPending={retryPending}
                  onDiscardPending={handleDiscardPending}
                  onCheckTerminal={showTerminalSurface}
                  className="h-full"
                />
              </div>
            )}
          </div>
        ) : enabled ? (
          <ChatSurface
            messages={messages}
            worktreeId={worktree.id}
            worktreePath={worktree.path}
            cliToolId={cliToolId}
            instanceId={instanceId}
            live={live}
            frame={terminal.output}
            onKeysSent={refresh}
            onSurfaceModeChange={handleSurfaceModeChange}
            // The card's phone budget, for the same reason: half of a 1280px
            // screen is not much wider than a phone, and the transcript must
            // keep its rows.
            compact
            history={chatHistory}
          />
        ) : (
          <div
            className="h-full"
            data-testid={`session-tile-placeholder-${worktree.id}`}
            aria-hidden="true"
          />
        )}
      </div>

      {/* Issue #2512: the composer, on both surfaces, only while on screen. */}
      {enabled && (
        <div
          ref={setComposerEl}
          className="shrink-0 border-t border-border p-2"
          data-testid={`session-tile-composer-${worktree.id}`}
        >
          <MessageInput
            worktreeId={worktree.id}
            cliToolId={cliToolId}
            instanceId={resolvedInstanceId}
            // Issue #4419: one draft per instance — the tile switches instances in place.
            draftScope="instance"
            isSessionRunning={terminal.isRunning}
            isSessionStarting={startingGate.starting}
            onOptimisticSend={sendOptimistic}
            onMessageSent={handleMessageSent}
            pendingInsertText={composerInsert?.target === resolvedInstanceId ? composerInsert.text : null}
            onInsertConsumed={clearComposerInsert}
            // Issue #2598: the tile's own height scope — not split 0's: the
            // tile's body is a fixed card's, not a pane's.
            heightScope={SESSION_TILE_COMPOSER_HEIGHT_SCOPE}
            maxHeight={composerMaxHeight}
            // Issue #3999: no send into this tile's plan review.
            planReviewActive={planReviewActive}
            // Issue #4606: the fence's answer holds the target until the roster is read again.
            onSendTargetChanged={holdStaleTarget}
            sendBlockedReason={sendHeld ? tWorktree('composer.sendTargetRefreshing') : null}
            isSendHeld={isSendHeld}
            onPreviousDraftSaved={notePreviousDraftSaved}
            autoYesSlot={
              <AutoYesToggle
                enabled={autoYes.enabled}
                expiresAt={autoYes.expiresAt}
                onToggle={autoYes.toggle}
                // Issue #3730: the same label the worktree screen shows.
                releasedByRestart={autoYes.releasedByRestart}
                // Issue #3863: the answer mode while ON, as the worktree screen shows it.
                answerMode={autoYes.answerMode}
                // Issue #3823: ON, but the server answers nothing of this tool.
                notAnswering={autoYes.notAnswering}
                lastAutoResponse={null}
                cliToolName={cliToolId}
                inline
                // Issue #4456: the tile switches instances in place; a refusal belongs to one.
                worktreeId={worktree.id}
                instanceId={resolvedInstanceId}
                instanceAutoYes={instanceAutoYes}
              />
            }
          />
        </div>
      )}
    </section>
  );
}

export default SessionTile;
