'use client';

/**
 * ChatTranscript — the chat surface's own transcript (Issue #2232).
 *
 * ## Why a second transcript exists
 *
 * Epic #2192 decided the chat surface would BE `HistoryPane` and that no second
 * transcript would be written (#2193 §3, #2194 §1). Issue #2232 withdrew both
 * decisions after the shipped screen was looked at: it was "the terminal hidden
 * and History widened", not a conversation. The two surfaces want opposite
 * things — a history browser wants many turns per screen and a chat wants the
 * reply — and the numbers say so: with `COLLAPSED_MAX_CHARS = 100`, 25 of this
 * repository's last 26 assistant rows (median 2,478 characters) were shown at
 * roughly 4% of their length.
 *
 * So this renders MESSAGES, not pairs: one row each, at `text-sm`, assistant
 * bodies in full with no expand toggle. Since Issue #2284 only the user's half
 * is a bubble — the reply is the page, at the row's full width.
 *
 * ## What the second implementation costs, and what it is not allowed to cost
 *
 * `HistoryPane`, `ConversationPairCard` and `lib/history-virtualization` are
 * untouched by this Issue — the History column and the phone's History tab must
 * render byte-identically after it. Consequences visible here:
 *
 *  - the Markdown styling is `.chat-md`, a namespace of its own. `.assistant-md`
 *    is shared with History and `/chat`'s `AssistantMessageList`, so widening it
 *    would change both;
 *  - the `isNearBottom` predicate and the #1123 fallback IDEA are reused, but
 *    the constants are chat's own (`lib/chat/chat-transcript-view`), because a
 *    row here is a message and there it is a pair;
 *  - the search highlight namespace is chat's own (`lib/chat/chat-search-
 *    namespace`), because `CSS.highlights` is one global registry and two
 *    surfaces sharing a key erase each other's marks.
 *
 * ## The #1123 fallback is not optional
 *
 * `@tanstack/react-virtual` materializes ZERO rows while the scroll element
 * measures 0px — which is the first render before the layout effect, SSR, and
 * every jsdom test. Without the plain-flow fallback the transcript is an empty
 * box in all three. See `CHAT_FALLBACK_RENDER_COUNT`.
 *
 * ## Chrome
 *
 * No "Message History" title, no display-limit select, no archived checkbox, no
 * user-only toggle — those are a browser's controls and this is a conversation.
 * Search survives, because chat can search today and removing it would be a
 * regression; it is a single icon floating over the top-right of the column,
 * which is also why it costs the transcript no height (the phone's vertical
 * budget, Issue #2106). Issue #2284 put ONE more icon beside it — the
 * tool-activity toggle — under the same rule: absolutely positioned, no height,
 * and it stands down while the search bar has the strip.
 *
 * ## The three folds answer to one toggle (Issue #2284)
 *
 * The tool section (`lib/chat/chat-tool-log`), the reasoning (#2272) and the
 * approval run (#2245) are the same kind of thing to a reader, so they are one
 * chip design and one control. The verdict is published down the tree through
 * `ChatToolActivityProvider`; a chip may be opened by hand and keeps that
 * position until the toggle moves again, at which point the whole column agrees
 * once more. A row holding a search hit gets its own provider, because a search
 * that reports a match inside a folded log has to show it.
 *
 * ## The live tail (Issue #2233)
 *
 * `liveTurn` is the reply currently being written. It is rendered INSIDE the
 * scroll container and OUTSIDE the virtualizer, and both halves are the point:
 *
 *  - inside the scroll container, so the in-flight body and the settled row that
 *    replaces it occupy the same place in the same column. Issue #2199 drew it
 *    in a footer strip, so completing a turn moved the paragraph to a different
 *    part of the screen in a different typeface;
 *  - outside the virtual list, because `@tanstack/react-virtual` unmounts every
 *    row beyond the visible window. A "generating" row at index `n-1` vanishes
 *    the moment the reader scrolls up — which is exactly why Issue #2194 put it
 *    in a footer in the first place, and that reason has not expired. It is
 *    a plain sibling after the sizer, so no `virtualItems` entry ever describes
 *    it and no scroll position can unmount it.
 *
 * What it costs: scrolling up moves the bubble off screen, because it is in the
 * flow rather than pinned to the viewport. That is answered by putting the
 * spinner on the jump control — `ChatSurface`'s chip until Issue #2283, and the
 * FAB below since.
 *
 * ## A ROW is no longer a MESSAGE (Issue #2245)
 *
 * `messageType === 'prompt'` rows are approval dialogs written by the poller,
 * Auto-Yes and the permission hook — 41 of the last 50 rows on one live worktree,
 * 43 on another — and this component used to draw each of them as an assistant
 * reply carrying the whole pane. They are now chips, and a RUN of them is one
 * collapsed row. So the virtualizer counts `rows`, not `messages`, and
 * `buildChatTranscriptRows` is the only place that mapping exists.
 *
 * The live tail is deliberately not part of that: it is still keyed off
 * `messages`, because a chip row has no in-flight form.
 *
 * ## Where the reader lands, and how they get to either end (Issue #2283)
 *
 * Two facts about this transcript make "scroll to the bottom" a hard problem
 * rather than a one-liner:
 *
 *  - a row is not 120px. `CHAT_ESTIMATED_MESSAGE_HEIGHT_PX` is what the
 *    virtualizer assumes before anything is measured, and on the worktree this
 *    Issue was filed against 13 of 208 rows were over 200 lines, the tallest
 *    33,476px. Any `scrollTop = scrollHeight` therefore aims at a height that
 *    is still mostly ESTIMATED, and is left behind — 7,770px short, measured —
 *    the moment the real tail is measured;
 *  - the rows that carry those measurements only mount once a previous aim
 *    brought them into the window, so the correction arrives AFTER
 *    `@tanstack/virtual-core` 3.16 has finished reconciling the scroll it was
 *    given (its `reconcileScroll` gives up after one stable frame).
 *
 * So the tail is not a position to jump to but a place to be HELD: see
 * `anchorToTail`. And because holding the tail is only possible from inside the
 * component that owns the virtualizer, this is also where the jump control
 * lives (the FAB, following the terminal surface's #1079 button) and where the
 * two ends are published from, for a parent that would otherwise write
 * `scrollTop` (see {@link ChatTranscriptScrollControls}).
 *
 * ## "The latest" is the head of the latest reply (Issue #2820)
 *
 * A reply row is drawn answer first, then Thinking, then Tool calls. With the
 * tool-activity toggle on, one codex turn measured 2,508px against a 728px
 * viewport, so holding the BOTTOM of that row put the answer 2,500px above the
 * reader. The anchor therefore aims at {@link resolveChatLandingTarget}: the
 * head of the latest reply (`align: 'start'`), or the end of the last row while
 * a turn is live or the latest row is not a reply. A head closer to the end than
 * one viewport is clamped to the bottom by the virtualizer itself, which is
 * what keeps a short reply exactly where #2283 put it.
 */

import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslations } from 'next-intl';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  History,
  Loader2,
  MessageSquare,
  Search,
  Wrench,
} from 'lucide-react';
import { Skeleton } from '@/components/ui';
import type { ChatMessage, RetryPendingOptions } from '@/types/models';
import type { CLIToolType } from '@/lib/cli-tools/types';
import type { ShowToast } from '@/types/markdown-editor';
import { useHighlightReapplyTick, useHistorySearch } from '@/hooks/useHistorySearch';
import { copyToClipboard } from '@/lib/clipboard-utils';
import { normalizeChatFilePath, isChatFilePathOutsideWorktree } from '@/lib/chat/chat-file-path';
import { probeChatFilePath } from '@/lib/chat/chat-file-probe';
import { useChatFileLinkScope } from '@/lib/chat/chat-file-link-scope';
import { ChatImageScopeProvider, type ChatImageScope } from '@/lib/chat/chat-image';
import {
  applyHistoryHighlights,
  clearHistoryHighlights,
  type HighlightOptions,
} from '@/lib/terminal-highlight';
import { chatSearchSections } from './chat-search-sections';
import { HISTORY_STICK_TO_BOTTOM_THRESHOLD_PX, isNearBottom } from '@/lib/history-virtualization';
import {
  buildChatTranscriptRows,
  CHAT_ESTIMATED_MESSAGE_HEIGHT_PX,
  CHAT_FALLBACK_RENDER_COUNT,
  CHAT_VIRTUAL_OVERSCAN,
  shouldShowLiveRoleHeader,
  type ChatTranscriptRow,
} from '@/lib/chat/chat-transcript-view';
import { isToolApprovalMessage } from '@/lib/chat/chat-tool-approvals';
import { resolveChatSearchNamespace } from '@/lib/chat/chat-search-namespace';
import { useChatToolActivityPreference } from '@/lib/chat/chat-tool-activity';
import {
  CHAT_BUBBLE_ASSISTANT_CLASS,
  CHAT_BUBBLE_MARKDOWN_BODY_CLASS,
  CHAT_BUBBLE_ROW_CLASS,
  CHAT_BUBBLE_TESTID,
  CHAT_TOOL_ACTIVITY_OPEN,
  ChatMarkdownBody,
  ChatMessageBubble,
  ChatToolActivityProvider,
  ChatToolApprovalGroup,
  isFoldedPaneScrape,
  type ChatToolActivityState,
} from './ChatMessageBubble';
import { CHAT_LIVE_TURN_TESTID, ChatLiveTurnBubble } from './ChatLiveTurnBubble';
import { HistorySearchBar } from './HistorySearchBar';

/**
 * [Issue #3503] The highlighter's options for one message: the raw text, and
 * where its reasoning / tool-log sections are — this surface draws them under
 * chips, after the answer, not in raw order.
 */
function searchHighlightOptions(sourceText: string | undefined): HighlightOptions {
  return sourceText === undefined
    ? {}
    : { sourceText, sections: chatSearchSections(sourceText) };
}

// ============================================================================
// Constants
// ============================================================================

/**
 * The scroll region's testid.
 *
 * `ChatSurface` follows the tail by resolving this element through the DOM (it
 * owns no ref into here), so the string is a contract between the two
 * components that the type checker cannot see — which is why it is exported and
 * pinned by a seam test rather than written twice.
 */
export const CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID = 'chat-transcript-scroll-container';

/**
 * The scroll-to-either-end FAB's testid (Issue #2283).
 *
 * One button, two states — see the file header. Exported because both this
 * component's suite and the surface above it need to assert that exactly ONE
 * jump control is on screen at a time.
 */
export const CHAT_TRANSCRIPT_JUMP_FAB_TESTID = 'chat-transcript-jump-fab';

/**
 * The tool-activity toggle's testid (Issue #2284).
 *
 * ONE control for the three folded logs on this surface — the tool section
 * (#2234 / #2284), the reasoning (#2272) and the approval run (#2245). They are
 * the same kind of thing to a reader, so three toggles would be three ways of
 * asking the same question, and the answer belongs to the column rather than to
 * whichever row happens to be on screen.
 */
export const CHAT_TRANSCRIPT_TOOL_ACTIVITY_TESTID = 'chat-transcript-tool-activity-toggle';

/**
 * The previous-session fold's toggle (Issue #2445).
 *
 * Exported because the fold is a statement about the SESSION and the suites
 * that assert it live above this component (`ChatSurface`, the two pane
 * wirings) as well as beside it.
 */
export const CHAT_PREVIOUS_SESSION_TOGGLE_TESTID = 'chat-previous-session-toggle';

/** The ended banner under the fold (Issue #2445). */
export const CHAT_SESSION_ENDED_BANNER_TESTID = 'chat-session-ended-banner';

/**
 * The disclosure region's DOM id, which the toggle names in `aria-controls`.
 *
 * Namespaced by `splitIndex` for the same reason the search highlights are
 * (`resolveChatSearchNamespace`): the PC mounts up to four of these side by
 * side, and a duplicated id would make every split's button point at the first
 * split's rows.
 */
export function chatPreviousSessionRegionId(splitIndex: number | undefined): string {
  return splitIndex === undefined
    ? 'chat-previous-session-region'
    : `chat-previous-session-region-${splitIndex}`;
}

/**
 * Animation-frame ceiling for the tail anchor (Issue #2283).
 *
 * The real transcript converged in six frames. Twelve leaves room for a longer
 * measurement cascade without letting a pathological one hold the scroll
 * position hostage; {@link CHAT_TAIL_ANCHOR_MAX_MS} is the second, independent
 * ceiling, because frames stop arriving in a background tab.
 */
const CHAT_TAIL_ANCHOR_MAX_FRAMES = 12;

/**
 * Consecutive frames with an unchanged total height that end the anchor. Two
 * would be enough for the measurements themselves; three absorbs the frame
 * `reconcileScroll` spends on its own stability check.
 */
const CHAT_TAIL_ANCHOR_STABLE_FRAMES = 3;

/** Wall-clock ceiling for one anchor run, in ms. */
const CHAT_TAIL_ANCHOR_MAX_MS = 600;

/**
 * The jump FAB's classes (Issue #2283).
 *
 * 36px square, so it clears the phone's tap-target floor with
 * `touch-manipulation`; `absolute`, so — like the search toggle it sits under —
 * it spends none of the transcript's height, which is what Issue #2106's
 * vertical budget requires of everything on this surface.
 */
const CHAT_JUMP_FAB_CLASS = [
  'absolute bottom-3 right-3 z-10 flex h-9 w-9 items-center justify-center rounded-full',
  'border border-border bg-surface-2/80 text-muted-foreground shadow-lg backdrop-blur',
  'transition-colors hover:bg-muted hover:text-foreground',
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring touch-manipulation',
].join(' ');

// ============================================================================
// Types
// ============================================================================

/**
 * The turn being generated right now (Issue #2233).
 *
 * A description of a state rather than a rendered node, so the transcript owns
 * the bubble's markup and cannot be handed something shaped differently from the
 * settled rows around it. Every field is optional because the weakest case is
 * real: `live.isRunning` with no progress body at all is what codex,
 * antigravity and vibe-local produce, and it still has to say "responding" in
 * this exact position.
 */
export interface ChatTranscriptLiveTurn {
  /** The `requestId` the settled row will carry; published as `data-turn-key`. */
  turnKey?: string;
  /** The progress frame counter behind `body`; published as `data-version`. */
  version?: number;
  /** The reply so far. Absent / empty renders the indicator alone. */
  body?: string;
  /** True when `body` does not start at the beginning of the turn (#2199). */
  partial?: boolean;
  /** The CLI is painting a thinking indicator rather than a plain "generating". */
  isThinking?: boolean;
  /**
   * Issue #2248: the turn has stopped and this body is being held until its
   * saved row arrives. Drawn by {@link ChatSettlingTurnBubble} instead of
   * {@link ChatLiveTurnBubble} — same bubble, no spinner, no "Responding…".
   */
  settling?: boolean;
}

/**
 * The two ends of the transcript, reachable through the virtualizer (#2283).
 *
 * `ChatSurface` holds no ref into this component and resolves the scroll
 * element by selector, so its own way back to the tail was
 * `scrollTop = scrollHeight` — which lands short for exactly the reason the
 * file header describes. These callbacks are how it borrows the virtualizer
 * instead, leaving ONE implementation of "the tail" in the one component that
 * can measure it.
 */
export interface ChatTranscriptScrollControls {
  /**
   * Land on the latest reply's head, or on the last row's end (Issue #2820's
   * {@link resolveChatLandingTarget}), and hold there while heights are measured.
   */
  scrollToLatest: () => void;
  /** Land on the first row and release the tail anchor. */
  scrollToTop: () => void;
}

/**
 * A row of the rendered column (Issue #2445).
 *
 * `ChatTranscriptRow` describes a row built out of MESSAGES and stays exactly
 * that — `lib/chat/chat-transcript-view` is shared with the tests that assert
 * the approval folding and the turn ordering, and neither of those has an
 * opinion about sessions. This local union adds the one row the fold needs (its
 * own header) and the one flag the fold needs on the rows underneath it, so the
 * virtualizer still counts ONE list and `messageRowIndexById` still resolves a
 * search hit to an index in it.
 */
type ChatDisplayRow =
  | { kind: 'previousSessionHeader'; key: string; count: number }
  | ({ previousSession?: boolean } & ChatTranscriptRow);

/** Where the tail anchor aims: a row index and the edge of it to align. */
export interface ChatLandingTarget {
  index: number;
  align: 'start' | 'end';
}

/**
 * Where "the latest" is, as a row and an edge (Issue #2820).
 *
 * Walks up from the last row, skipping the rows that are not a reply — an
 * approval run and a folded pane scrape (`isFoldedPaneScrape`) — and stops at
 * the first row that is anything else. An assistant `normal` message there is
 * the latest reply, and its HEAD is the landing. Anything else (a user row, the
 * previous-session header, another message type) means the newest thing is not
 * a reply, and the landing stays the end of the last row, as #2283 left it.
 * While a turn is live (`liveTurn`, generating or settling) the newest thing is
 * the bubble under the list, so the landing is the end as well.
 *
 * No heights are read: `scrollToIndex(index, { align: 'start' })` is clamped to
 * the bottom of the scroll range by the virtualizer, so a reply shorter than
 * the viewport still lands at the bottom. Exported for its unit test only.
 */
export function resolveChatLandingTarget(
  rows: ReadonlyArray<{ readonly kind: string; readonly message?: ChatMessage }>,
  hasLiveTurn: boolean,
): ChatLandingTarget | null {
  const lastIndex = rows.length - 1;
  if (lastIndex < 0) return null;
  const tail: ChatLandingTarget = { index: lastIndex, align: 'end' };
  if (hasLiveTurn) return tail;
  for (let index = lastIndex; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.kind === 'approvals') continue;
    const message = row.kind === 'message' ? row.message : undefined;
    if (!message) return tail;
    if (isFoldedPaneScrape(message)) continue;
    return message.role === 'assistant' && message.messageType === 'normal'
      ? { index, align: 'start' }
      : tail;
  }
  return tail;
}

/** One in-flight run of the tail anchor (Issue #2283). */
interface TailAnchorRun {
  /** The pending `requestAnimationFrame` handle, or null between frames. */
  frame: number | null;
  /** Frames elapsed, against {@link CHAT_TAIL_ANCHOR_MAX_FRAMES}. */
  frames: number;
  /** Frames with an unchanged total height, against the stable-frame ceiling. */
  stableFrames: number;
  /** The total height the last aim was taken against. */
  totalSize: number;
  /** [#2820] The landing the last aim was taken at. */
  target: ChatLandingTarget;
  /** `Date.now()` past which the run ends however the frames are going. */
  deadline: number;
}

export interface ChatTranscriptProps {
  /** The transcript, chronologically ordered. NOT grouped into pairs. */
  messages: ChatMessage[];
  worktreeId: string;
  /**
   * Issue #2345: `Worktree.path`, this worktree's absolute root.
   *
   * What turns `/Users/…/worktree/workspace/notes.md` — the shape codex writes
   * both as a Markdown destination and as bare prose — into the worktree-relative
   * path the file API can actually serve. Optional, and falls back to
   * {@link useChatFileLinkScope} for the mounts whose parent builds its child
   * props as one frozen object (`TerminalSplitPaneContent`). With neither, an
   * absolute path is passed through unchanged, which is the pre-#2345 behaviour.
   */
  worktreePath?: string;
  /** Metadata only — the messages are already filtered by the caller's fetch. */
  cliToolId?: CLIToolType;
  /**
   * Issue #2445: the agent instance these rows belong to. Metadata only, and
   * used for exactly one thing — re-closing the previous-session fold when the
   * column starts showing a different instance's conversation.
   */
  instanceId?: string;
  isLoading?: boolean;
  /**
   * Issue #5023: the reads of this history keep failing. No skeleton is drawn,
   * and an empty column does not say there are no messages. A prop of its own
   * rather than `isLoading={false}`: that reads as "the history has arrived",
   * and an ended session would fix its previous rows before there are any.
   */
  historyReadFailing?: boolean;
  className?: string;
  onFilePathClick?: (path: string) => void;
  showToast?: ShowToast;
  onInsertToMessage?: (content: string) => void;
  /**
   * Issue #1121: re-send an optimistic message whose send failed. Issue #4503: `{ confirmedResend:
   * true }` for an unknown send the person confirmed sending again.
   */
  onRetryPending?: (tempId: string, options?: RetryPendingOptions) => void;
  /** Issue #1121: discard an optimistic message whose send failed. */
  onDiscardPending?: (tempId: string) => void;
  /** Issue #4503: show the terminal, to check whether a send whose outcome is unknown arrived. */
  onCheckTerminal?: () => void;
  /**
   * Issue #744's per-split highlight isolation, applied to chat's own namespace.
   * Omit on the phone / a single mount.
   */
  splitIndex?: number;
  /**
   * Issue #2233: the turn being generated, drawn as the last bubble in the
   * column. `null` / omitted means nothing is running. See the file header for
   * why it is neither a virtualized row nor a footer.
   */
  liveTurn?: ChatTranscriptLiveTurn | null;
  /**
   * Issue #2445: the pane has been asked, and there is no session behind these
   * rows (`ChatSurface`'s `isChatSessionEnded`).
   *
   * What it turns on here is a way of READING the rows, never a change to them:
   * the saved rows that were already on screen when the verdict arrived go into
   * a fold that starts closed, and an ended banner is drawn under it. Nothing
   * is written, no `archived` flag is faked, and the whole presentation is
   * withdrawn the moment a session exists again.
   *
   * Deliberately a prop rather than a second read of the polled state: the
   * surface above already owns that read, and two components deciding "is it
   * dead" from the same two flags is how they end up disagreeing.
   */
  sessionEnded?: boolean;
  /**
   * Issue #2283: published on mount and withdrawn on unmount, so a parent can
   * jump this transcript through the VIRTUALIZER rather than by writing
   * `scrollTop`. See {@link ChatTranscriptScrollControls}.
   */
  onScrollControlsChange?: (controls: ChatTranscriptScrollControls | null) => void;
  /**
   * Issue #2821: draw none of the top-right icon buttons — the tool-activity
   * toggle and the search toggle.
   *
   * For a mount whose parent owns that corner: on the phone, `MobileTerminalTab`
   * floats its surface pill over exactly these 28px icons, so they could be
   * neither seen nor pressed, and the pill carries the tool-activity toggle
   * instead. The search BAR is not affected: while search is open it is drawn
   * whatever this says, so a parent that opens search another way still gets
   * the bar. Omit (the default) everywhere else.
   */
  hideCornerControls?: boolean;
  /**
   * Issue #2823: open the search bar, input focused, on the window event
   * `chat-search-open` (the phone's "More actions" sheet). Only the phone's
   * chat surface passes it: none of the PC split's transcripts may answer.
   */
  openSearchOnWindowEvent?: boolean;
  /**
   * Issue #2823: the top offset class of the top-right strip. Replaces the
   * default `top-2` (two `top-*` classes resolve by stylesheet order). The
   * phone passes a lower one so the bar opens below its surface pill.
   */
  searchBarTopClassName?: string;
}

// ============================================================================
// Sub-components
// ============================================================================

/**
 * The transcript's ONE loading state (Issue #2232).
 *
 * Before this, `HistoryPane` drew a card skeleton and `ChatSurface` drew its own
 * hint line, so the chat surface could show two different "nothing here yet"
 * statements at once. Bubble-shaped, alternating sides, so the loaded layout
 * does not jump.
 */
function ChatTranscriptLoading() {
  const t = useTranslations('worktree');
  return (
    <div data-testid="chat-transcript-loading" role="status" aria-label={t('chatTranscript.loading')}>
      {[0, 1, 2].map((i) => (
        <div key={i} className={`mb-4 flex flex-col gap-1 ${i % 2 === 0 ? 'items-end' : 'items-start'}`}>
          <Skeleton className="h-3 w-24" />
          <Skeleton className={`h-14 rounded-2xl ${i % 2 === 0 ? 'w-2/3' : 'w-11/12'}`} />
        </div>
      ))}
    </div>
  );
}

/**
 * A body that has stopped growing and has no saved row yet (Issue #2248).
 *
 * ## Why this is a second component and not a flag on `ChatLiveTurnBubble`
 *
 * The two states differ in exactly one row of markup — the live bubble's
 * spinner-and-"Responding…" line is replaced by a single quiet label — and in
 * nothing else. Everything the reader looks at is the SAME: the same
 * {@link CHAT_BUBBLE_ROW_CLASS} row, the same {@link CHAT_BUBBLE_ASSISTANT_CLASS}
 * bubble, the same {@link CHAT_BUBBLE_MARKDOWN_BODY_CLASS} body through the same
 * Markdown renderer, in the same place in the same column. That is Issue #2233's
 * rule and this Issue inherits it: a turn ending must not move a paragraph or
 * change its typeface, and neither must its row finally landing.
 *
 * Because the class strings are shared constants rather than copies, the drift
 * that a duplicated bubble would normally invite cannot happen silently — and
 * `ChatTranscript-settling-2248.test.tsx` compares the two rendered class
 * strings to each other anyway.
 *
 * ## What it must not say
 *
 * No spinner and no `chatSurface.generating`. Issue #2238's defect was a surface
 * that claimed to be responding when nothing was running, and a hold is exactly
 * the state where that claim would be false. `data-settling="true"` is on the
 * row so the real screen and an E2E run can tell the two apart without reading
 * prose (`data-turn-key` / `data-version` were already there).
 */
function ChatSettlingTurnBubble({
  turnKey,
  version,
  body,
  partial = false,
  showHeader = false,
  onFilePathClick,
}: {
  turnKey?: string;
  version?: number;
  body?: string;
  partial?: boolean;
  showHeader?: boolean;
  onFilePathClick: (path: string) => void;
}) {
  const t = useTranslations('worktree');
  const hasBody = typeof body === 'string' && body.length > 0;

  return (
    <div
      data-testid={CHAT_LIVE_TURN_TESTID}
      data-role="assistant"
      data-settling="true"
      data-turn-key={turnKey}
      data-version={version === undefined ? undefined : String(version)}
      data-has-body={hasBody ? 'true' : 'false'}
      role="group"
      aria-label={t('chatSurface.settlingLabel')}
      className={CHAT_BUBBLE_ROW_CLASS}
    >
      {showHeader && (
        <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
          <span className="font-medium">{t('conversation.assistant')}</span>
        </div>
      )}

      <div data-testid={CHAT_BUBBLE_TESTID} className={CHAT_BUBBLE_ASSISTANT_CLASS}>
        {hasBody && (
          <div
            data-testid="chat-live-turn-body"
            data-markdown="true"
            className={CHAT_BUBBLE_MARKDOWN_BODY_CLASS}
          >
            <ChatMarkdownBody content={body as string} onFilePathClick={onFilePathClick} />
          </div>
        )}

        {/* Under the body, in the live bubble's place, so the label swapping for
            the spinner moves nothing above it. Not an `aria-live` region: the
            turn is over, and there is nothing left to announce. */}
        <div
          data-testid="chat-settling-turn-note"
          className={[
            'flex flex-wrap items-center gap-2 text-xs text-muted-foreground',
            hasBody ? 'mt-1.5' : '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          <span>{t('chatSurface.settling')}</span>
          {partial && (
            <span
              data-testid="chat-live-turn-partial"
              className="rounded border border-warning-border bg-warning-subtle px-1 py-0.5 text-warning-foreground"
            >
              {t('chatSurface.progressPartial')}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The previous session's fold, as the first row of the column (Issue #2445).
 *
 * A row of the virtual list rather than a header above it, and that is the
 * whole reason it looks like this. The alternative — a heading in flow above
 * the sizer — shifts every offset `@tanstack/react-virtual` computes against
 * the scroll element by its own height, which is the arithmetic behind #2283's
 * "lands 7,770px short". As a row it is measured like any other and the tail
 * anchor keeps working unchanged.
 *
 * `count` is the number of SAVED, non-archived messages inside the fold — user,
 * assistant and saved approval rows alike. Not chips, not pairs, and not the
 * server's total: a display limit or a page boundary means the column holds
 * what it fetched, and the number has to describe what opening the fold will
 * actually show.
 */
function ChatPreviousSessionHeader({
  count,
  isOpen,
  regionId,
  onToggle,
}: {
  count: number;
  isOpen: boolean;
  regionId: string;
  onToggle: () => void;
}) {
  const t = useTranslations('worktree');
  const Chevron = isOpen ? ChevronDown : ChevronRight;
  return (
    <div className="mb-2 flex w-full items-center">
      <button
        type="button"
        data-testid={CHAT_PREVIOUS_SESSION_TOGGLE_TESTID}
        data-count={String(count)}
        onClick={onToggle}
        aria-expanded={isOpen}
        aria-controls={regionId}
        aria-label={
          isOpen
            ? t('chatTranscript.previousSession.collapse')
            : t('chatTranscript.previousSession.expand')
        }
        className="flex min-h-[32px] items-center gap-1.5 rounded-full border border-border bg-surface-2 px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring touch-manipulation"
      >
        <History size={12} aria-hidden="true" />
        <span>{t('chatTranscript.previousSession.summary', { count })}</span>
        <Chevron size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * "This conversation is over" (Issue #2445).
 *
 * Two sentences, from two keys, because they answer to different owners. The
 * first is `terminal.sessionEnded`, shared verbatim with `TerminalDisplay`'s
 * #842 placeholder so the two output surfaces cannot describe the same dead
 * session differently. The second is chat's own: the terminal has no History
 * column to point at.
 *
 * A plain sibling after the virtual list rather than a row in it, so it cannot
 * be scrolled past, cannot be unmounted by the virtualizer, and — unlike a row
 * beyond index 40 — is still drawn in the #1123 fallback that every jsdom test
 * and every first paint runs through.
 */
function ChatSessionEndedBanner() {
  const t = useTranslations('worktree');
  return (
    <div
      data-testid={CHAT_SESSION_ENDED_BANNER_TESTID}
      role="status"
      className="mt-2 flex flex-col gap-0.5 rounded-lg border border-border bg-surface-2 px-3 py-2 text-xs text-muted-foreground"
    >
      <span>{t('terminal.sessionEnded')}</span>
      <span>{t('chatTranscript.previousSession.hint')}</span>
    </div>
  );
}

/** The transcript's ONE empty state. */
function ChatTranscriptEmpty() {
  const t = useTranslations('worktree');
  return (
    <div
      data-testid="chat-transcript-empty"
      className="flex flex-col items-center justify-center gap-1 py-10 text-center text-muted-foreground"
    >
      <MessageSquare className="mb-1 h-10 w-10 opacity-50" aria-hidden="true" />
      <p className="text-sm">{t('chatTranscript.empty')}</p>
      <p className="text-xs">{t('chatTranscript.emptyHint')}</p>
    </div>
  );
}

// ============================================================================
// Main component
// ============================================================================

export const ChatTranscript = memo(function ChatTranscript({
  messages,
  worktreeId,
  worktreePath,
  cliToolId,
  instanceId,
  isLoading = false,
  historyReadFailing = false,
  className = '',
  onFilePathClick,
  showToast,
  onInsertToMessage,
  onRetryPending,
  onDiscardPending,
  onCheckTerminal,
  splitIndex,
  liveTurn = null,
  sessionEnded = false,
  onScrollControlsChange,
  hideCornerControls = false,
  openSearchOnWindowEvent = false,
  searchBarTopClassName = 'top-2',
}: ChatTranscriptProps) {
  const t = useTranslations('worktree');
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const highlightNamespace = useMemo(
    () => resolveChatSearchNamespace(splitIndex),
    [splitIndex],
  );

  // ---------------------------------------------------------------
  // Archived rows are not part of this conversation (Issue #2445)
  // ---------------------------------------------------------------
  // The PC split shares ONE fetch between the History column and this surface,
  // `includeArchived` and all — so turning "show archived" on in the browser
  // used to push retired rows into the chat. Search already refused them
  // (`!m.archived`, below, since #2232); this is the display side agreeing, and
  // everything downstream — the rows, the count in the fold, the empty state,
  // the virtualizer's indices — is derived from this array rather than from
  // `messages`.
  //
  // Returns the argument itself when nothing is archived, which is the normal
  // case, so the memos below are not handed a fresh identity on every poll.
  const visibleMessages = useMemo(() => {
    const kept = messages.filter((m) => !m.archived);
    return kept.length === messages.length ? messages : kept;
  }, [messages]);

  // ---------------------------------------------------------------
  // The previous session (Issue #2445)
  // ---------------------------------------------------------------
  // Two questions, and they are not the same one:
  //
  //  1. **is the presentation on?** `sessionEnded` from the surface, AND the
  //     first history fetch has landed. A transcript that is still loading has
  //     no rows to call previous, and switching on mid-fetch would fold an
  //     empty column and then have to unfold it;
  //  2. **which rows are previous?** The ids that were on screen when (1)
  //     turned on — snapshotted once, held until it turns off again.
  //
  // (2) is a snapshot rather than a predicate because of what happens next. The
  // reader sends a message to a dead pane: the #1121 bubble is optimistic and
  // is trivially excluded, but the moment the server echo replaces it that row
  // is a plain saved user message like any other, and `isRunning` may not have
  // come back yet (the two arrive on different clocks, and the Issue asks for
  // the reversed order to work). A predicate would fold the message the reader
  // just sent into a closed group and make it disappear; a snapshot cannot,
  // because that row's id was never in it.
  const isEndedPresentation = sessionEnded && !isLoading;

  // The conversation this column is showing. A change of any part of it is a
  // different transcript, so the snapshot and the fold both start over.
  const conversationKey = `${worktreeId}|${cliToolId ?? ''}|${instanceId ?? ''}`;
  const previousIdsRef = useRef<ReadonlySet<string> | null>(null);
  const conversationKeyRef = useRef(conversationKey);
  if (conversationKeyRef.current !== conversationKey) {
    conversationKeyRef.current = conversationKey;
    previousIdsRef.current = null;
  }
  if (!isEndedPresentation) {
    previousIdsRef.current = null;
  } else if (previousIdsRef.current === null) {
    // Taken during render, not in an effect: an effect would paint one frame
    // with every row unclassified — i.e. the dead session's conversation shown
    // as the current one, which is the defect.
    previousIdsRef.current = new Set(
      visibleMessages.filter((m) => !m.optimisticState).map((m) => m.id),
    );
  }
  const previousIds = previousIdsRef.current;

  const { previousMessages, currentMessages } = useMemo(() => {
    if (previousIds === null || previousIds.size === 0) {
      return { previousMessages: [] as ChatMessage[], currentMessages: visibleMessages };
    }
    const previous: ChatMessage[] = [];
    const current: ChatMessage[] = [];
    for (const message of visibleMessages) {
      // `optimisticState` is re-checked rather than trusted to the snapshot: a
      // discarded-and-retried send keeps its tempId, and a retry must not be
      // able to walk a row into the fold.
      if (!message.optimisticState && previousIds.has(message.id)) previous.push(message);
      else current.push(message);
    }
    return { previousMessages: previous, currentMessages: current };
  }, [previousIds, visibleMessages]);

  const previousSessionCount = previousMessages.length;
  /**
   * Whether the fold is on screen at all.
   *
   * Zero previous rows is a real state and it draws NOTHING: a dead pane whose
   * only rows are a pending send, and a dead pane with no displayable rows at
   * all (an all-archived column included), both keep the existing layout — the
   * ordinary bubbles in the first case, `ChatTranscriptEmpty` and its "send to
   * start a session" hint in the second. A banner there would be a second copy
   * of the sentence the empty state already says.
   */
  const hasPreviousSession = isEndedPresentation && previousSessionCount > 0;

  const [isPreviousSessionOpen, setIsPreviousSessionOpen] = useState(false);
  const togglePreviousSession = useCallback(() => {
    setIsPreviousSessionOpen((open) => !open);
  }, []);
  // Closed again whenever the presentation goes away — a session coming back,
  // the column switching instance — so the NEXT dead session is met by a closed
  // fold rather than by whatever the reader left open on the last one. The
  // state is deliberately not persisted: it is a reading position, not a
  // preference.
  useEffect(() => {
    if (!hasPreviousSession) setIsPreviousSessionOpen(false);
  }, [hasPreviousSession]);
  useEffect(() => {
    setIsPreviousSessionOpen(false);
  }, [conversationKey]);

  const previousSessionRegionId = useMemo(
    () => chatPreviousSessionRegionId(splitIndex),
    [splitIndex],
  );

  /** Whether the view is pinned to the newest message (follow mode). */
  const isPinnedToBottomRef = useRef(true);
  /** Previous rendered row count, to detect appended messages. */
  const prevRowCountRef = useRef(-1);
  /**
   * Previous `isLoading` (Issue #2283). The skeleton being replaced by the list
   * changes no message count, so without this the commonest way of arriving at
   * a full transcript — a fetch resolving — looks like "nothing happened".
   */
  const prevIsLoadingRef = useRef(isLoading);
  /**
   * The row count, readable from inside an animation frame (Issue #2283), where
   * the `rows` closure belongs to whichever render scheduled the frame.
   */
  const rowCountRef = useRef(0);
  /**
   * Which end the FAB offers. In STATE, unlike `isPinnedToBottomRef`, because
   * the button has to re-render on it; the ref stays the one the layout effects
   * and animation frames read, since they run before React commits.
   */
  const [isAtTail, setIsAtTail] = useState(true);

  // ---------------------------------------------------------------
  // Search (Issue #716's hook, one stage shorter)
  // ---------------------------------------------------------------
  // `HistoryMatch` was always keyed by messageId; History had to translate
  // messageId → pairId → row index because its rows are pairs. Here a row IS a
  // message, so the translation is a single map.
  //
  // [#2245] Approval rows are excluded. Their `content` is the pane dump this
  // Issue stopped rendering, so a hit inside one could not be highlighted (there
  // is no `data-message-id` element to mark) and every search for a command name
  // would land on dozens of invisible rows before reaching the reply that
  // mentions it.
  //
  // [#2445] The haystack is what is ON SCREEN. A closed fold's rows are not
  // rendered, so searching them would report matches the reader cannot see and
  // `scrollToIndex` would have no row to aim at; opening the fold puts them
  // back in, and closing it re-runs the search (the hook re-fingerprints on the
  // array) so no count and no current match survives its own row going away.
  // Archived rows are excluded either way — they are not in `visibleMessages`
  // at all, and the `!m.archived` clause stays as the belt to that braces.
  const searchableMessages = useMemo(
    () => {
      const source = isPreviousSessionOpen ? visibleMessages : currentMessages;
      return source.filter(
        (m) =>
          !m.archived &&
          !isToolApprovalMessage(m) &&
          typeof m.content === 'string' &&
          m.content.length > 0,
      );
    },
    [visibleMessages, currentMessages, isPreviousSessionOpen],
  );

  const {
    isOpen: isSearchOpen,
    query: searchQuery,
    matchCount,
    currentIndex,
    isAtMaxMatches,
    matchPositions,
    currentMatch,
    openSearch,
    closeSearch,
    setQuery: setSearchQuery,
    onCompositionStart,
    onCompositionEnd,
    nextMatch,
    prevMatch,
  } = useHistorySearch({ messages: searchableMessages });

  const isSearchActive = isSearchOpen && matchPositions.length > 0;

  // [Issue #3503] The raw text each hit's offsets index into. A Markdown body's
  // mermaid fences are drawn as diagrams with their source folded underneath,
  // so the highlighter needs the text as written to place hits inside and after
  // them (`applyHistoryHighlights`' `sourceText`).
  const searchSourceById = useMemo(
    () => new Map(searchableMessages.map((m) => [m.id, m.content])),
    [searchableMessages],
  );

  // ---------------------------------------------------------------
  // Tool activity (Issue #2284)
  // ---------------------------------------------------------------
  // One verdict for the whole column, remembered per browser. Read during the
  // first render rather than in an effect, which is `useHistoryFilters`'
  // pattern for `commandmate:showArchived`: an effect would paint every chip
  // closed and then open them, and the reader's own preference is not a thing
  // to flicker through.
  //
  // [#2821] Read from the page-wide store rather than held per mount, so the
  // PC's side-by-side transcripts and the phone's pill button all move together.
  const [showToolActivity, toggleToolActivity] = useChatToolActivityPreference();

  const toolActivityValue = useMemo<ChatToolActivityState>(
    () => ({ showAll: showToolActivity }),
    [showToolActivity],
  );

  // Rows holding a search hit open their chips regardless of the toggle.
  //
  // The alternative — leave them shut — is a search that reports N matches and
  // then shows the reader a row with no visible match in it, because the words
  // it hit are inside a folded log. `content` is searched WHOLE (see
  // `searchableMessages`), so the tool section is inside the haystack whether
  // or not it is on screen; this is what puts it back on screen. Every matched
  // row, not just the current one, because the highlight pass below marks every
  // mounted match and cannot mark what is unmounted.
  const searchHitMessageIds = useMemo(() => {
    if (!isSearchOpen || matchPositions.length === 0) return null;
    return new Set(matchPositions.map((match) => match.messageId));
  }, [isSearchOpen, matchPositions]);

  // Reset search when the worktree context changes.
  useEffect(() => {
    closeSearch();
    // Intentionally excludes closeSearch: reset only on worktree change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [worktreeId]);

  // [#2823] Opening search from outside: the phone's "More actions" sheet
  // raises a window event, as it does for `TerminalDisplay`. Opt-in, so one
  // sheet row cannot open every transcript of the PC split. Every request also
  // asks for focus (the bar focuses on MOUNT only), served in an effect so it
  // lands after the sheet's focus trap restores focus in the same commit.
  const cornerRef = useRef<HTMLDivElement>(null);
  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  useEffect(() => {
    if (!openSearchOnWindowEvent) return;
    const handleOpen = () => {
      openSearch();
      setSearchFocusRequest((n) => n + 1);
    };
    window.addEventListener('chat-search-open', handleOpen);
    return () => window.removeEventListener('chat-search-open', handleOpen);
  }, [openSearchOnWindowEvent, openSearch]);
  useEffect(() => {
    if (searchFocusRequest === 0) return;
    cornerRef.current?.querySelector('input')?.focus();
  }, [searchFocusRequest]);

  // ---------------------------------------------------------------
  // Rows (Issue #2245)
  // ---------------------------------------------------------------
  // Bubbles and folded approval groups, in transcript order. Also the only
  // place `showHeader` is decided, so a chip group cannot change how many
  // "Assistant" labels the column carries.
  //
  // [#2445] One list, three segments when a previous session is on screen: the
  // fold's own header, the folded rows (only while it is open), then everything
  // that is not previous — the #1121 pending bubble, its failed twin, and the
  // saved row the server echoed back after a send to the dead pane. The two
  // halves are built separately on purpose: `showHeader` is then computed
  // within each, so the first row after the fold always carries its role label
  // instead of reading as a continuation of a conversation that has ended.
  const rows = useMemo<ChatDisplayRow[]>(() => {
    if (!hasPreviousSession) return buildChatTranscriptRows(visibleMessages);
    const folded: ChatDisplayRow[] = isPreviousSessionOpen
      ? buildChatTranscriptRows(previousMessages).map((row) => ({ ...row, previousSession: true }))
      : [];
    return [
      { kind: 'previousSessionHeader', key: 'previous-session-header', count: previousSessionCount },
      ...folded,
      ...buildChatTranscriptRows(currentMessages),
    ];
  }, [
    hasPreviousSession,
    isPreviousSessionOpen,
    visibleMessages,
    previousMessages,
    currentMessages,
    previousSessionCount,
  ]);
  rowCountRef.current = rows.length;

  // [#2820] Where the anchor aims, readable from inside an animation frame for
  // the same reason as `rowCountRef`.
  const hasLiveTurn = liveTurn !== null;
  const landingTarget = useMemo(
    () => resolveChatLandingTarget(rows, hasLiveTurn),
    [rows, hasLiveTurn],
  );
  const landingTargetRef = useRef<ChatLandingTarget | null>(landingTarget);
  landingTargetRef.current = landingTarget;

  // ---------------------------------------------------------------
  // Virtualization
  // ---------------------------------------------------------------
  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => CHAT_ESTIMATED_MESSAGE_HEIGHT_PX,
    overscan: CHAT_VIRTUAL_OVERSCAN,
    getItemKey: (index) => rows[index]?.key ?? index,
  });

  const virtualItems = rowVirtualizer.getVirtualItems();
  // Stable key for the mounted window, so the highlight effect re-runs as rows
  // mount and unmount during scrolling.
  const renderedRange =
    virtualItems.length > 0
      ? `${virtualItems[0].index}-${virtualItems[virtualItems.length - 1].index}`
      : '';

  // messageId → ROW index. A search match names a message; the virtualizer
  // scrolls to a row, and since #2245 those are no longer the same number.
  const messageRowIndexById = useMemo(() => {
    const map = new Map<string, number>();
    rows.forEach((row, index) => {
      // [#2445] The fold's header names no message; a hit can never resolve to
      // it, and it must not shift the indices of the rows that follow.
      if (row.kind === 'previousSessionHeader') return;
      if (row.kind === 'message') map.set(row.message.id, index);
      else for (const entry of row.entries) for (const id of entry.messageIds) map.set(id, index);
    });
    return map;
  }, [rows]);

  // ---------------------------------------------------------------
  // Holding the tail (Issue #2283)
  // ---------------------------------------------------------------
  // A single `scrollToIndex(last, 'end')` does not land on the last row of a
  // transcript whose rows have never been measured — see the file header. So
  // the aim is REPEATED while the total height keeps moving under it, and the
  // run ends on the first of three things: three frames with an unchanged
  // total, {@link CHAT_TAIL_ANCHOR_MAX_FRAMES} frames, or
  // {@link CHAT_TAIL_ANCHOR_MAX_MS} of wall clock. The real transcript
  // converged in six frames.
  //
  // `scrollToIndex`, never `scrollTop = scrollHeight`: only the virtualizer
  // knows where an unmeasured row ENDS, and the direct assignment is what
  // stopped 7,770px short.
  const tailAnchorRef = useRef<TailAnchorRun | null>(null);

  const stopTailAnchor = useCallback(() => {
    const run = tailAnchorRef.current;
    tailAnchorRef.current = null;
    if (run && run.frame !== null) cancelAnimationFrame(run.frame);
  }, []);

  /**
   * [#2820] How far the scroll position is from where `target` puts it, in px.
   * `getOffsetForIndex` is the virtualizer's own answer, clamp included, so a
   * head that would scroll past the bottom is compared against the bottom.
   */
  const distanceFromLanding = useCallback(
    (target: ChatLandingTarget): number => {
      const container = scrollContainerRef.current;
      const offset = rowVirtualizer.getOffsetForIndex(target.index, target.align)?.[0];
      if (!container || offset === undefined) return Number.POSITIVE_INFINITY;
      return Math.abs(container.scrollTop - offset);
    },
    [rowVirtualizer],
  );

  const anchorToTail = useCallback(() => {
    stopTailAnchor();
    const target = landingTargetRef.current;
    if (target === null) return;
    rowVirtualizer.scrollToIndex(target.index, { align: target.align });
    // SSR / a jsdom environment without frames still gets the aim above; only
    // the correction needs a frame loop.
    if (typeof requestAnimationFrame !== 'function') return;

    const run: TailAnchorRun = {
      frame: null,
      frames: 0,
      stableFrames: 0,
      totalSize: rowVirtualizer.getTotalSize(),
      target,
      deadline: Date.now() + CHAT_TAIL_ANCHOR_MAX_MS,
    };
    const step = () => {
      run.frame = null;
      // A newer run, or an unmount, has taken over.
      if (tailAnchorRef.current !== run) return;
      run.frames += 1;
      const next = landingTargetRef.current;
      if (
        next === null ||
        !isPinnedToBottomRef.current ||
        run.frames > CHAT_TAIL_ANCHOR_MAX_FRAMES ||
        Date.now() > run.deadline
      ) {
        tailAnchorRef.current = null;
        return;
      }
      const totalSize = rowVirtualizer.getTotalSize();
      // [#2820] Re-aim on three things, not one: the total moving (#2283), the
      // landing itself moving, and — on the FIRST frame only — the position
      // having been moved off it. `ChatSurface`'s own follow writes
      // `scrollTop = scrollHeight` in the same commit as this run's first aim
      // (a parent's layout effect runs after its child's), so that write is
      // visible by frame 1; checking later frames would fight a reader who
      // scrolls away while the run is still settling.
      const isSettled =
        totalSize === run.totalSize &&
        next.index === run.target.index &&
        next.align === run.target.align &&
        (run.frames > 1 || distanceFromLanding(next) <= 1);
      if (isSettled) {
        run.stableFrames += 1;
        if (run.stableFrames >= CHAT_TAIL_ANCHOR_STABLE_FRAMES) {
          tailAnchorRef.current = null;
          return;
        }
      } else {
        run.stableFrames = 0;
        run.totalSize = totalSize;
        run.target = next;
        rowVirtualizer.scrollToIndex(next.index, { align: next.align });
      }
      run.frame = requestAnimationFrame(step);
    };
    tailAnchorRef.current = run;
    run.frame = requestAnimationFrame(step);
  }, [rowVirtualizer, stopTailAnchor, distanceFromLanding]);

  useEffect(() => stopTailAnchor, [stopTailAnchor]);

  const scrollToLatest = useCallback(() => {
    isPinnedToBottomRef.current = true;
    setIsAtTail(true);
    anchorToTail();
  }, [anchorToTail]);

  const scrollToTop = useCallback(() => {
    // Explicitly UNPINNED: the reader asked for the beginning of the
    // conversation, and the next message arriving must not drag them back down
    // (Issue #2283). The anchor is cancelled rather than left to notice, so it
    // cannot re-aim between here and the reader's next scroll.
    stopTailAnchor();
    isPinnedToBottomRef.current = false;
    setIsAtTail(false);
    if (rowCountRef.current > 0) rowVirtualizer.scrollToIndex(0, { align: 'start' });
  }, [rowVirtualizer, stopTailAnchor]);

  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    // [#2820] Parked at the latest reply's head is following too: within the
    // same 80px of the landing as `isNearBottom` allows of the bottom.
    const target = landingTargetRef.current;
    const pinned =
      isNearBottom({
        scrollTop: container.scrollTop,
        scrollHeight: container.scrollHeight,
        clientHeight: container.clientHeight,
      }) ||
      (target !== null &&
        target.align === 'start' &&
        distanceFromLanding(target) <= HISTORY_STICK_TO_BOTTOM_THRESHOLD_PX);
    // [#2283] While an anchor run is in flight the only scrolls are its own,
    // and its intermediate frames are BY CONSTRUCTION short of the bottom —
    // that gap is what it exists to close. Reading one of them as "the reader
    // scrolled up" is how the run would cancel itself one frame in and leave
    // the view exactly where the bug report found it.
    if (!pinned && tailAnchorRef.current !== null) return;
    isPinnedToBottomRef.current = pinned;
    setIsAtTail(pinned);
  }, [distanceFromLanding]);

  // Land on the tail, and stay there while the rows are measured.
  //
  // [#2283] THREE things put the tail in front of the reader, and only the
  // third was handled before this Issue:
  //
  //  1. the transcript MOUNTING onto a history that is already there — which is
  //     what the terminal → chat toggle does. The `previous === -1` baseline
  //     return this replaced meant that path aimed at nothing at all, so the
  //     toggle landed wherever the estimated-height sizer happened to put it:
  //     scrollTop 33,060 of 59,044, around the third of 208 rows;
  //  2. the loading skeleton being replaced by the list. No message count
  //     changes across that swap, so an append-shaped condition cannot see it;
  //  3. messages being appended, which is what the effect already followed.
  //
  // [#2820] And two more that move the landing without adding a message: a live
  // turn appearing or going away (the landing flips between the end and the
  // reply's head), and the tool-activity toggle (the reply row's height).
  //
  // Skipped during an active search so the match's own `scrollToIndex` is not
  // overridden — #1123's rule, inherited from `HistoryPane`.
  const prevHasLiveTurnRef = useRef(hasLiveTurn);
  const prevShowToolActivityRef = useRef(showToolActivity);
  useLayoutEffect(() => {
    const previousCount = prevRowCountRef.current;
    const wasLoading = prevIsLoadingRef.current;
    const hadLiveTurn = prevHasLiveTurnRef.current;
    const hadToolActivity = prevShowToolActivityRef.current;
    const current = visibleMessages.length;
    prevRowCountRef.current = current;
    prevIsLoadingRef.current = isLoading;
    prevHasLiveTurnRef.current = hasLiveTurn;
    prevShowToolActivityRef.current = showToolActivity;

    if (isLoading || isSearchActive || rows.length === 0) return;
    if (!isPinnedToBottomRef.current) return;
    // Triggered by a new MESSAGE and aimed at the last ROW: an approval that
    // folds into an existing group adds no row, and the tail to follow is
    // whatever the row list ends with.
    const isFirstRenderableList = previousCount === -1 || wasLoading;
    const isLandingMoved =
      hadLiveTurn !== hasLiveTurn || hadToolActivity !== showToolActivity;
    if (!isFirstRenderableList && !isLandingMoved && current <= previousCount) return;
    anchorToTail();
  }, [
    visibleMessages.length,
    rows.length,
    isLoading,
    isSearchActive,
    hasLiveTurn,
    showToolActivity,
    anchorToTail,
  ]);

  // Publish the two ends, so the surface above can borrow the virtualizer
  // instead of writing `scrollTop` (Issue #2283). Withdrawn on unmount, so a
  // parent cannot hold a closure over a dead virtualizer — and so a parent that
  // renders something else in this slot (every `ChatSurface` suite that stubs
  // this component) is told it has no controls and keeps its own fallback.
  useEffect(() => {
    if (!onScrollControlsChange) return;
    onScrollControlsChange({ scrollToLatest, scrollToTop });
    return () => onScrollControlsChange(null);
  }, [onScrollControlsChange, scrollToLatest, scrollToTop]);

  // Home / End on the transcript itself (Issue #2283). `tabIndex={0}` below is
  // what makes the scroll region focusable at all — without it the browser
  // routes these keys to the document and the transcript never sees them.
  // Neither key is in `KEYBOARD_SHORTCUTS`, so nothing else is claiming them; a
  // typing target is still left alone, where Home/End mean start/end of the
  // text.
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Home' && event.key !== 'End') return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (rowCountRef.current === 0) return;
      event.preventDefault();
      if (event.key === 'End') scrollToLatest();
      else scrollToTop();
    },
    [scrollToLatest, scrollToTop],
  );

  // Materialize the current match's row before the highlight effect goes
  // looking for its DOM node: an off-screen row is unmounted and cannot be
  // queried. Changing the mounted window bumps `renderedRange`, which re-runs
  // the effect below.
  useEffect(() => {
    if (!isSearchOpen || !currentMatch) return;
    const rowIndex = messageRowIndexById.get(currentMatch.messageId);
    if (rowIndex === undefined) return;
    rowVirtualizer.scrollToIndex(rowIndex, { align: 'center' });
  }, [isSearchOpen, currentMatch, messageRowIndexById, rowVirtualizer]);

  // [Issue #3503] Re-apply once a mermaid diagram in a mounted row has drawn
  // (or been redrawn for a new theme): its row changed height under the marks.
  const diagramSettledTick = useHighlightReapplyTick(scrollContainerRef, isSearchActive);

  // Apply per-message highlights to whatever is mounted, and bring the current
  // match into view.
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    if (!isSearchOpen || matchPositions.length === 0) {
      clearHistoryHighlights(highlightNamespace);
      return;
    }

    let currentMatchElement: HTMLElement | null = null;
    for (const match of matchPositions) {
      const element = container.querySelector(
        `[data-message-id="${CSS.escape(match.messageId)}"]`,
      );
      if (!element) continue; // row not mounted yet; applied on its next mount
      const isCurrent = currentMatch?.messageId === match.messageId;
      applyHistoryHighlights(
        element,
        match.ranges,
        isCurrent ? currentMatch.localIndex : -1,
        highlightNamespace,
        searchHighlightOptions(searchSourceById.get(match.messageId)),
      );
      if (isCurrent && element instanceof HTMLElement) currentMatchElement = element;
    }

    if (currentMatchElement && typeof currentMatchElement.scrollIntoView === 'function') {
      currentMatchElement.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }

    return () => {
      clearHistoryHighlights(highlightNamespace);
    };
  }, [
    isSearchOpen,
    matchPositions,
    currentMatch,
    highlightNamespace,
    renderedRange,
    searchSourceById,
    diagramSettledTick,
  ]);

  // ---------------------------------------------------------------
  // Row rendering
  // ---------------------------------------------------------------

  // `t` churns identity on every render (#1219 / #1032) and these callbacks are
  // handed to a memoized bubble for every mounted row, so it is read through a
  // ref: stable identity, toast text still resolved fresh at click time.
  const tRef = useRef(t);
  tRef.current = t;

  // [#2345] The prop wins; the screen's scope is the fallback for the mounts
  // whose parent cannot pass it (see `ChatTranscriptProps.worktreePath`).
  const fileLinkScope = useChatFileLinkScope();
  const resolvedWorktreePath = worktreePath ?? fileLinkScope.worktreePath;
  // [#3120] What a body's images are fetched against — the same worktree and
  // root the file links above resolve with.
  const imageScope: ChatImageScope = useMemo(
    () => ({ worktreeId, worktreePath: resolvedWorktreePath }),
    [worktreeId, resolvedWorktreePath],
  );

  /**
   * Open a path from a message body — but only after asking whether it is here.
   *
   * Issue #2274: the linkifier used to hand this callback paths it had sliced
   * out of the middle of somebody else's relative path, and the file panel
   * opened a tab for each one and then failed inside it. A body is prose written
   * by a language model, so even a correctly detected path is only a CLAIM about
   * this worktree; {@link probeChatFilePath} is what turns it into an answer.
   *
   * Only a definite "no" from the server stops the open (see the probe): a
   * network failure leaves the panel to report its own error rather than this
   * surface asserting the file is absent when it does not know.
   *
   * [#4501] A path OUTSIDE this worktree is not asked about at all — the files
   * API cannot serve it, so the question is not "is it there" but "it is not
   * this worktree's". It is copied instead, so the reader still has the path.
   */
  const handleFilePathClick = useCallback(
    (path: string) => {
      const open = onFilePathClick;
      if (!open) return;
      // [#2345] ONE normalization for both affordances — the bare-path button
      // and the Markdown link — because they were both broken by the same
      // thing. `null` means the href was never a file (an anchor, an external
      // URL, the worktree root itself), and nothing at all should happen.
      const target = normalizeChatFilePath(path, resolvedWorktreePath);
      if (target === null) return;
      // [#4501] Decided by the same function that produced `target`, so the
      // string copied and the verdict cannot disagree.
      if (isChatFilePathOutsideWorktree(path, resolvedWorktreePath)) {
        void (async () => {
          try {
            await copyToClipboard(target);
            showToast?.(tRef.current('conversation.filePathOutsideWorktree'), 'info');
          } catch {
            showToast?.(tRef.current('conversation.filePathOutsideWorktreeNoCopy'), 'error');
          }
        })();
        return;
      }
      void (async () => {
        const probe = await probeChatFilePath(worktreeId, target);
        if (probe === 'missing') {
          showToast?.(tRef.current('conversation.filePathMissing'), 'error');
          return;
        }
        open(target);
      })();
    },
    [onFilePathClick, worktreeId, resolvedWorktreePath, showToast],
  );

  const handleCopy = useCallback(
    async (content: string) => {
      try {
        await copyToClipboard(content);
        showToast?.(tRef.current('history.copied'), 'success');
      } catch {
        showToast?.(tRef.current('history.copyFailed'), 'error');
      }
    },
    [showToast],
  );

  const renderRow = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return null;
      if (row.kind === 'previousSessionHeader') {
        return (
          <ChatPreviousSessionHeader
            count={row.count}
            isOpen={isPreviousSessionOpen}
            regionId={previousSessionRegionId}
            onToggle={togglePreviousSession}
          />
        );
      }
      // [#2445] The retired look, applied to the ROW rather than to the message.
      // `ChatMessageBubble` already dims an `archived` row with the same
      // `opacity-60`, and reaching that branch by setting `archived: true` on a
      // copy is exactly what this Issue forbids: it would put a lie about the
      // database into the object every action on the bubble is handed.
      const dim = (node: React.ReactNode) =>
        row.previousSession ? (
          <div data-previous-session="true" className="opacity-60">
            {node}
          </div>
        ) : (
          node
        );
      if (row.kind === 'approvals') {
        return dim(<ChatToolApprovalGroup entries={row.entries} />);
      }
      const bubble = (
        <ChatMessageBubble
          message={row.message}
          showHeader={row.showHeader}
          // [#2458] The turn boundary and its clock. Carried on the row rather
          // than recomputed here: `buildChatTranscriptRows` is the only place
          // that knows which turn the row above belonged to, and the two
          // segments (#2445's fold) are built by separate calls so neither can
          // reach across it.
          header={row.header}
          onFilePathClick={handleFilePathClick}
          onCopy={handleCopy}
          onInsertToMessage={onInsertToMessage}
          onRetryPending={onRetryPending}
          onDiscardPending={onDiscardPending}
          onCheckTerminal={onCheckTerminal}
        />
      );
      // [#2284] A nested provider, so the override is scoped to the one row and
      // ends when the search does — the toggle's own value is untouched, and
      // closing the search folds the row back up without asking the reader.
      if (searchHitMessageIds?.has(row.message.id)) {
        return dim(
          <ChatToolActivityProvider value={CHAT_TOOL_ACTIVITY_OPEN}>
            {bubble}
          </ChatToolActivityProvider>,
        );
      }
      return dim(bubble);
    },
    [
      rows,
      handleFilePathClick,
      handleCopy,
      onInsertToMessage,
      onRetryPending,
      onDiscardPending,
      onCheckTerminal,
      searchHitMessageIds,
      isPreviousSessionOpen,
      previousSessionRegionId,
      togglePreviousSession,
    ],
  );

  // Issue #2248: a HELD body is below the reader exactly as a live one is, so
  // the way back is still offered — but "still responding" would be a lie about
  // a turn that has already stopped, so only a non-settling tail earns the
  // spinner. Issue #2283 moved this verdict here with the control it dresses.
  const isGeneratingTurn = liveTurn !== null && liveTurn.settling !== true;

  const renderContent = () => {
    if (isLoading && !historyReadFailing) return <ChatTranscriptLoading />;
    // "No messages yet" under a bubble that is visibly being written is a lie
    // the reader can see. The live tail below is the content in that case. Nor
    // can it be said of a history that has not been read (#5023).
    if (rows.length === 0) {
      return liveTurn || (historyReadFailing && messages.length === 0) ? null : (
        <ChatTranscriptEmpty />
      );
    }

    // [#1123] Zero-measurement fallback. See the file header: without this the
    // transcript is empty on the first paint and in every jsdom test.
    if (virtualItems.length === 0) {
      return (
        <div
          data-testid="chat-transcript-fallback-list"
          // [#2445] The disclosure's region, on whichever list container is the
          // one actually drawing the folded rows. `aria-controls` has to resolve
          // in both branches or it resolves in neither.
          id={hasPreviousSession ? previousSessionRegionId : undefined}
        >
          {rows.slice(0, CHAT_FALLBACK_RENDER_COUNT).map((row, index) => (
            <div key={row.key}>{renderRow(index)}</div>
          ))}
        </div>
      );
    }

    return (
      <div
        id={hasPreviousSession ? previousSessionRegionId : undefined}
        style={{ height: rowVirtualizer.getTotalSize(), width: '100%', position: 'relative' }}
      >
        {virtualItems.map((virtualRow) => (
          <div
            key={virtualRow.key}
            data-index={virtualRow.index}
            ref={rowVirtualizer.measureElement}
            className="absolute left-0 top-0 w-full"
            style={{ transform: `translateY(${virtualRow.start}px)` }}
          >
            {renderRow(virtualRow.index)}
          </div>
        ))}
      </div>
    );
  };

  return (
    <div
      data-testid="chat-transcript"
      data-tool-activity={showToolActivity ? 'shown' : 'folded'}
      role="log"
      aria-label={t('chatTranscript.regionLabel')}
      className={['relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-surface', className]
        .filter(Boolean)
        .join(' ')}
    >
      {/* The scroll region is the ONLY thing in the flow. Everything else floats
          over it, so the surface spends none of the phone's vertical budget
          (Issue #2106) on chrome. `min-h-0` is what lets it shrink inside the
          flex column instead of pushing its parent taller. */}
      <div
        ref={scrollContainerRef}
        data-testid={CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID}
        onScroll={handleScroll}
        onKeyDown={handleKeyDown}
        // [#2283] Focusable, which is the whole reason Home/End can reach the
        // handler above. `TerminalDisplay` has carried the same `tabIndex={0}`
        // on its own scroll region since #1079.
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-3"
      >
        {/* [#2284] Everything that can be folded is inside here, so the
            provider wraps the scroll region rather than the whole surface —
            the toggle above is the thing that WRITES the verdict and has no
            business reading it back through a context. */}
        <ChatToolActivityProvider value={toolActivityValue}>
          <ChatImageScopeProvider value={imageScope}>
            {renderContent()}

            {/* [#2233] The live tail. A plain sibling of the list — never an entry
                in `virtualItems` — so no scroll position can unmount it, and inside
                the scroll region so it sits exactly where its settled row will.

                [#2248] Two bubbles, one position: while the turn is generating, and
                then while its body is HELD waiting for the saved row. The second
                wears the same classes with the spinner and "Responding…" taken off,
                so the turn ending changes nothing on screen but that one line. */}
            {liveTurn &&
              (liveTurn.settling ? (
                <ChatSettlingTurnBubble
                  turnKey={liveTurn.turnKey}
                  version={liveTurn.version}
                  body={liveTurn.body}
                  partial={liveTurn.partial}
                  showHeader={shouldShowLiveRoleHeader(visibleMessages[visibleMessages.length - 1])}
                  onFilePathClick={handleFilePathClick}
                />
              ) : (
                <ChatLiveTurnBubble
                  turnKey={liveTurn.turnKey}
                  version={liveTurn.version}
                  body={liveTurn.body}
                  partial={liveTurn.partial}
                  isThinking={liveTurn.isThinking}
                  showHeader={shouldShowLiveRoleHeader(visibleMessages[visibleMessages.length - 1])}
                  onFilePathClick={handleFilePathClick}
                />
              ))}

            {/* [#2445] Under the fold and under anything sent since, so the last
                thing the reader sees above the composer is what pressing send
                will do. Withdrawn the instant a session exists again. */}
            {hasPreviousSession && <ChatSessionEndedBanner />}
          </ChatImageScopeProvider>
        </ChatToolActivityProvider>
      </div>

      {/* [#2283] One circular button for both ends of the conversation,
          following the terminal surface's #1079 FAB: at the tail it offers the
          BEGINNING, anywhere else it offers the end. Never a `scrollTop`
          assignment — both directions go through the virtualizer, and the down
          direction goes through the anchor, because the tail of an unmeasured
          list is not a number this component can name yet.

          It is also where Issue #2233's "still responding, below you" lands
          while this transcript is the one on screen. The live bubble sits in
          the flow, so scrolling up carries it off; the spinner here is the one
          place that fact can be stated without pinning a second copy of the
          reply to the viewport. `ChatSurface` withdraws its own chip as soon as
          this component publishes its scroll controls, so the reader is never
          offered two ways back at once. */}
      {rows.length > 0 &&
        (isAtTail ? (
          <button
            type="button"
            data-testid={CHAT_TRANSCRIPT_JUMP_FAB_TESTID}
            data-direction="top"
            onClick={scrollToTop}
            aria-label={t('chatTranscript.jumpToTop')}
            title={t('chatTranscript.jumpToTop')}
            className={CHAT_JUMP_FAB_CLASS}
          >
            <ArrowUp size={16} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            data-testid={CHAT_TRANSCRIPT_JUMP_FAB_TESTID}
            data-direction="latest"
            data-generating={isGeneratingTurn ? 'true' : undefined}
            onClick={scrollToLatest}
            aria-label={
              isGeneratingTurn
                ? t('chatSurface.jumpToLatestGenerating')
                : t('chatSurface.jumpToLatest')
            }
            title={
              isGeneratingTurn
                ? t('chatSurface.jumpToLatestGenerating')
                : t('chatSurface.jumpToLatest')
            }
            className={CHAT_JUMP_FAB_CLASS}
          >
            {isGeneratingTurn ? (
              <Loader2 size={16} className="animate-spin" aria-hidden="true" />
            ) : (
              <ArrowDown size={16} aria-hidden="true" />
            )}
          </button>
        ))}

      {/* Search, and the tool-activity toggle beside it. One icon each, or the
          search bar once it is open. Absolutely positioned so neither costs the
          transcript any height (Issue #2106's vertical budget) and so opening
          the bar never reflows the transcript under the reader.

          [#2284] The toggle stands down while the bar is open: this strip has
          no left edge to grow into, and on a 360px phone a 28px button beside
          the bar is what pushes it off the pane. Nothing is lost by yielding —
          a search hit opens the chips in its own row anyway (see
          `searchHitMessageIds`), which is the only reason to want them open
          while searching.

          [#2821] `hideCornerControls` withdraws both icons (the phone's surface
          pill sits on top of them and carries the tool-activity toggle
          itself). The search bar still renders whenever search is open, so the
          strip stays the one place the bar lives.

          [#2823] `searchBarTopClassName` lowers the strip on the phone, so the
          bar opens below the surface pill rather than under it.

          [#4942] Capped to the transcript (with `min-w-0` below), so the bar's
          input shrinks in a narrow split instead of running out to the left. */}
      <div
        ref={cornerRef}
        className={`pointer-events-none absolute right-2 ${searchBarTopClassName} z-10 flex max-w-[calc(100%-1rem)] items-start justify-end gap-1`}
      >
        {!isSearchOpen && !hideCornerControls && (
          <div className="pointer-events-auto">
            <button
              type="button"
              data-testid={CHAT_TRANSCRIPT_TOOL_ACTIVITY_TESTID}
              onClick={toggleToolActivity}
              aria-pressed={showToolActivity}
              aria-label={
                showToolActivity
                  ? t('chatTranscript.toolActivity.hide')
                  : t('chatTranscript.toolActivity.show')
              }
              title={
                showToolActivity
                  ? t('chatTranscript.toolActivity.hide')
                  : t('chatTranscript.toolActivity.show')
              }
              className={[
                'rounded-full border border-border p-1.5 shadow-sm backdrop-blur transition-colors',
                'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring touch-manipulation',
                showToolActivity
                  ? 'bg-accent-500/15 text-accent-700 hover:bg-accent-500/25 dark:text-accent-400'
                  : 'bg-surface-2/80 text-muted-foreground hover:bg-muted hover:text-foreground',
              ].join(' ')}
            >
              <Wrench size={14} aria-hidden="true" />
            </button>
          </div>
        )}
        {(isSearchOpen || !hideCornerControls) && (
          <div className="pointer-events-auto min-w-0">
            {isSearchOpen ? (
              <HistorySearchBar
                query={searchQuery}
                onQueryChange={setSearchQuery}
                matchCount={matchCount}
                currentIndex={currentIndex}
                onNext={nextMatch}
                onPrev={prevMatch}
                onClose={closeSearch}
                isAtMaxMatches={isAtMaxMatches}
                onCompositionStart={onCompositionStart}
                onCompositionEnd={onCompositionEnd}
              />
            ) : (
              <button
                type="button"
                data-testid="chat-transcript-search-toggle"
                onClick={openSearch}
                aria-label={t('chatTranscript.openSearch')}
                title={t('chatTranscript.openSearch')}
                className="rounded-full border border-border bg-surface-2/80 p-1.5 text-muted-foreground shadow-sm backdrop-blur transition-colors hover:bg-muted hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring touch-manipulation"
              >
                <Search size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

export default ChatTranscript;
