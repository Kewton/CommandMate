'use client';

/**
 * ChatSurface (Issue #2194)
 *
 * Turns the chat output surface from "a transcript you can read" into "a surface
 * you can work on". Issue #2193 put `HistoryPane` where `TerminalDisplay` used to
 * be; this wraps that pane in the four things a working surface needs and the
 * transcript alone does not give you:
 *
 *   1. a generating indicator, so a turn in flight is visible — and, since Issue
 *      #2199, the in-flight body itself for the two tools that can produce one;
 *   2. a live region that survives virtualization;
 *   3. a dialog card for the states chat used to be unable to drive at all
 *      (selection list / pager / unreadable frame / a wait nobody could parse);
 *   4. follow-the-tail with a "jump to latest" chip when the reader has scrolled
 *      up, on the same discipline `TerminalDisplay` follows output on.
 *
 * ## (3) was a dead end until Issue #2254
 *
 * Epic #2192's decision 5 said those four states were terminal-only, so what
 * this surface drew for them was a banner and one button: "open the terminal".
 * **That decision is withdrawn by Issue #2254.** The banner told the user what
 * was happening and then took the screen away from them — and on a phone the
 * terminal is a different tab, so answering a dialog meant abandoning the
 * transcript they were reading.
 *
 * The live region now carries {@link ChatDialogCard}: the pane's own last rows
 * (`frame`, clipped by `lib/chat/dialog-frame`), with the state's own controls
 * directly underneath — `NavigationButtons` for a selection list or a pager,
 * `TerminalEscapeHatch` for a frame nobody classified, and `PromptAnswerKeys`
 * (the `1`–`9` / `y` / `n` characters #2254 added to the special-keys
 * vocabulary) wherever the answer is a character rather than a direction. The
 * banner survives, reworded from "go to the terminal" to "you can do this here",
 * and its button stays as a secondary way out.
 *
 * Because those controls are HERE, the PC footer must not draw them too:
 * `TerminalSplitPaneContent` gates its `showNav` / `showEscapeHatch` on
 * `surfaceMode`, and the phone's docked `NavigationButtons`
 * (`WorktreeDetailRefactored`) is gated the same way. `PromptPanel` /
 * `MobilePromptSheet` are NOT — see "What this deliberately does NOT do".
 *
 * "One copy at a time" only works if the copies are the same control. For a
 * selection list they were not, from Issue #2297 until Issue #3305: the card
 * grew number keys and claude's two labelled commits, and the terminal mounts
 * stayed the bare arrow pad. All three now mount `SelectionListKeys`, and what
 * it draws is decided in `lib/session/selection-list-ops`.
 *
 * ## Where the in-flight reply lives (Issue #2233 moved it)
 *
 * (1) and (2) used to be one footer strip below the transcript. That kept the
 * body mounted while the reader scrolled, which was the whole point, but it also
 * meant the reply grew in one place — `.assistant-md`, `text-xs`, full pane
 * width, clamped to `max-h-[7.5rem]` — and then vanished and reappeared as a
 * settled bubble somewhere else, in `.chat-md` at `text-sm`. Issue #2233 hands
 * the state to `ChatTranscript` as `liveTurn`, which draws it as the last bubble
 * in the column: inside the scroll region, outside the virtual list. Nothing can
 * unmount it — #2194's reason is preserved — and completing the turn changes
 * nothing on screen but the spinner going away.
 *
 * What this surface keeps is the consequence of that move: the live bubble is in
 * the flow, so scrolling up carries it off screen. Something must therefore say
 * "still running, and it is below you" — the jump-to-latest chip below did,
 * until Issue #2283 moved the whole job to the transcript's own FAB.
 *
 * ## Who owns the way back to the tail (Issue #2283)
 *
 * `ChatTranscript`, now. Two follows aimed at the same place from here, and both
 * of them were `scrollTop = scrollHeight` — which, against a virtual list whose
 * tail rows have never been measured, lands 7,770px short and then falls further
 * behind with every measurement that arrives. The transcript publishes
 * {@link ChatTranscriptScrollControls} on mount, and:
 *
 *  - the chip's jump uses them when they are there, so it reaches the real end;
 *  - the chip itself is WITHDRAWN when they are there, because the transcript is
 *    drawing its own FAB and two ways back is one too many. It stays for a
 *    caller whose transcript publishes nothing — every suite in this directory
 *    that stubs `ChatTranscript`, and any future slot filled with something
 *    else;
 *  - the mount-time follow is gone. It fired before the virtual list had
 *    replaced the #1123 fallback, so it moved a DOM that was about to be thrown
 *    away and nothing re-aimed afterwards. The transcript's own anchor is what
 *    lands the first paint now.
 *
 * The `shrink-0` live region that remains holds the terminal banner alone.
 *
 * ## The transcript it wraps (Issue #2232)
 *
 * Originally `HistoryPane`, on the Epic's decision that the chat surface would
 * BE the History pane and that no second transcript would be written. **Both of
 * those decisions were withdrawn by Issue #2232** — the shipped screen was "the
 * terminal hidden and History widened", and the two surfaces want opposite
 * things (History clamps an assistant reply to 100 characters, which hid ~96% of
 * this repository's rows). The body is now `ChatTranscript`: message-level
 * bubbles, user right, assistant left, replies in full.
 *
 * The price of that second implementation is that the first one does not move.
 * `HistoryPane`, `ConversationPairCard` and `lib/history-virtualization` are
 * untouched, so the History column and the phone's History tab render exactly as
 * before; see `ChatTranscript`'s header for what that forces (a `.chat-md`
 * namespace of its own, chat's own virtualization constants, chat's own search
 * highlight namespace).
 *
 * ## What this deliberately does NOT do
 *
 * - **No prompt UI for an ANSWERABLE wait.** When a wait carries options, the
 *   composer's own `PromptPanel` (PC) / `MobilePromptSheet` (phone) is already
 *   on screen in chat mode — #2193 left the whole input half untouched precisely
 *   so it would be. A second copy here would be two controls answering one
 *   dialog, which is why {@link resolveBlockedReason} still returns `null` for
 *   it and Issue #2254 changed nothing about that branch. The card appears only
 *   where the composer has nothing to offer.
 * - **No free text.** The card sends fixed key names through `/special-keys`.
 *   `/send`'s `prompt_waiting` guard is untouched (Issue #2254 scope).
 * - **No prompt auto-answering.** Auto-Yes calls `detectPrompt` directly and does
 *   not pass through anything this component can see; nothing here may touch it.
 * - **No new session-start path.** The empty state (now `ChatTranscript`'s, and
 *   the only one on the surface — Issue #2232 folded this component's duplicate
 *   hint line into it) is a *label*. Starting a session on send is `/send`'s
 *   existing behavior and stays there.
 *
 * ## Theme
 *
 * Theme-following, like the transcript it wraps. The terminal is a permanently dark
 * island because it mirrors a fixed xterm palette; a transcript is not, so every
 * color here is a semantic token and no light-on-dark is written into a shared
 * child. The ONE exception is the dialog card's frame, which reproduces a pane's
 * own SGR colours and is therefore dark in both themes — expressed with the
 * `terminal-surface` / `terminal-foreground` tokens rather than raw `gray-*`,
 * see `ChatDialogCard`.
 */

import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowDown, Forward, Loader2, TerminalSquare } from 'lucide-react';
import { useSessionRelays } from '@/lib/relay/use-session-relays';
import { relayToneNeedsAttention, resolveRelayBadges, resolveRelayStrip } from '@/lib/relay/relay-badges';
import {
  ChatTranscript,
  CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID,
  type ChatTranscriptLiveTurn,
  type ChatTranscriptScrollControls,
} from '@/components/worktree/ChatTranscript';
import { ChatDialogCard } from '@/components/worktree/ChatDialogCard';
import { extractDialogFrameTail } from '@/lib/chat/dialog-frame';
import { NavigationButtons } from '@/components/worktree/NavigationButtons';
import { TerminalEscapeHatch } from '@/components/worktree/TerminalEscapeHatch';
import { DismissPanelKeys, PromptAnswerKeys } from '@/components/worktree/PromptAnswerKeys';
import { SelectionListKeys } from '@/components/worktree/SelectionListKeys';
import { hasDismissablePanelFooter, isTrustConfirmationFrame } from '@/lib/detection/selection-shape';
import type { ChatMessage, LivePromptData, RetryPendingOptions } from '@/types/models';
import { derivePromptView } from '@/lib/session/prompt-view';
import { offersPlanReviewControls, readSelectionListFrame } from '@/lib/session/selection-list-ops';
import type { CLIToolType } from '@/lib/cli-tools/types';
import type { SurfaceMode } from '@/types/ui-state';
import type { ShowToast } from '@/types/markdown-editor';
import { isNearBottom } from '@/lib/history-virtualization';
import {
  useChatTurnProgress,
  type ChatTurnProgressView,
} from '@/hooks/useChatTurnProgress';
import { SessionStartingNotice } from '@/components/worktree/SessionStartingNotice';
import {
  sessionStartingScopeKey,
  useSessionStartingGate,
} from '@/hooks/useSessionStartingGate';

// ============================================================================
// Constants
// ============================================================================

/**
 * How this component reaches the scroll element it has to follow.
 *
 * `ChatTranscript` owns its scroll region (`overflow-y-auto` on the div it marks
 * with this testid) and exposes no ref for it, so the DOM is the only seam
 * available from outside. Queried within this surface's own root rather than the
 * document, so a second transcript mounted elsewhere on a PC split screen can
 * never be the one that gets scrolled.
 *
 * Built from the testid the transcript exports rather than a literal, so the two
 * halves of the seam cannot be renamed apart. Every consumer tolerates a miss:
 * with `ChatTranscript` mocked, or before it has mounted, there is simply no
 * follow behavior — never a crash.
 */
export const CHAT_SCROLL_CONTAINER_SELECTOR = `[data-testid="${CHAT_TRANSCRIPT_SCROLL_CONTAINER_TESTID}"]`;

/**
 * How long after a key is sent the dialog card asks for the pane a SECOND time
 * (Issue #2297).
 *
 * `useSpecialKeys` already fires `onKeysSent` `NAV_KEY_REFRESH_DELAY_MS` (100 ms)
 * after the POST resolves, and the route already dropped this session's capture
 * cache entry before answering. Neither is enough on its own, and the reason is
 * the shared cache rather than either of them: the entry is dropped BEFORE the
 * TUI has repainted, so whichever reader captures first — this refresh, the
 * sidebar status probe — stores the PRE-repaint frame
 * and `CACHE_TTL_MS` (5 s) then serves it to everyone. The user sees the
 * highlight fail to move and presses the key again.
 *
 * The server half of the fix is `REPAINT_INVALIDATE_DELAY_MS`, which drops the
 * entry a second time once the repaint has had 250 ms. This is the client half:
 * one more refresh, after that second drop, so the card actually re-reads the
 * pane instead of waiting for the next poll. 400 ms leaves 150 ms of slack over
 * the server's timer and stays inside the Issue's 1-second budget.
 *
 * Only the DIALOG CARD pays it — the footer strips keep their single refresh,
 * because they sit next to a terminal that is polling on its own.
 */
export const DIALOG_REPAINT_REFRESH_MS = 400;

/**
 * Rows a selection list needs before the card is given a taller box.
 *
 * ## The two mistakes this number sits between (Issue #2326)
 *
 * Issue #2309 raised the card's height cap for every `selectionList`, and both
 * halves of that turned out to be wrong on real frames:
 *
 *  - **too tall for a short list.** claude's folder-trust dialog is two
 *    options, and the frame the phone's own suite renders is four rows. A
 *    four-row dialog in a 315px box is 187px of transcript spent on
 *    whitespace, which is Issue #2106's vertical budget given away for
 *    nothing;
 *  - **too short for a long one.** Command Code's `/model` is 76 rows after
 *    Issue #2326's crop, walked with arrows because #2297 correctly refuses it
 *    number keys, and the phone's `max-h-32` shows eight of them.
 *
 * 24 rows is the smallest list that does not fit the taller of the two default
 * caps: `max-h-64` is 256px, which at the card's `text-[11px] leading-snug`
 * (15.125px measured) holds 16 rows plus the `p-2` padding. A list past that is
 * one the reader would otherwise have to scroll a small box to see, which is
 * the situation the concession is for; anything shorter keeps the budget.
 */
export const SELECTION_LIST_TALL_CARD_MIN_ROWS = 24;

/**
 * Why the banner exists, in the order the reason is chosen.
 *
 * Pager is resolved BEFORE selection list because server-side it is a subset of
 * it (`isPagerActive` ⊂ `isSelectionListActive`, see `PaneTerminalState`), so a
 * pager frame raises both flags and "you are in a pager" is the more specific —
 * and more actionable — of the two sentences.
 *
 * `dismissablePanel` (Issue #2369) sits AFTER both of those and BEFORE
 * `unclassified`. It is disjoint from all three by construction — the detector
 * answers `waiting` with a reason that is in neither `SELECTION_LIST_REASONS`
 * nor the unclassified floor — so the position decides nothing today; it is
 * written this way to say which reading wins if a frame ever carried two. A
 * screen that offers a highlight AND a dismiss is a selection list whose Esc is
 * one of its keys, and it keeps its arrows.
 */
export type ChatSurfaceBlockedReason =
  | 'pager'
  | 'selectionList'
  | 'dismissablePanel'
  | 'unclassified'
  | 'promptUnreadable';

/** i18n key (under `worktree.chatSurface`) for each reason. */
const BLOCKED_REASON_KEY: Record<ChatSurfaceBlockedReason, string> = {
  pager: 'chatSurface.reasonPager',
  selectionList: 'chatSurface.reasonSelectionList',
  dismissablePanel: 'chatSurface.reasonDismissablePanel',
  unclassified: 'chatSurface.reasonUnclassified',
  promptUnreadable: 'chatSurface.reasonPromptUnreadable',
};

/**
 * Issue #3758: the banner for a selection list that is a folder-trust
 * confirmation. Not a reason of its own — the card, its keys and every gate
 * keyed on `'selectionList'` stay exactly as they are; only the sentence says
 * which screen it is, and that the agent waits until it is answered.
 */
const TRUST_CONFIRMATION_REASON_KEY = 'chatSurface.reasonTrustConfirmation';

// ============================================================================
// Types
// ============================================================================

/**
 * The polled session state this surface renders.
 *
 * Sourced from `useTerminalPanePolling` on both screens. Note what the hook
 * actually returns: `terminal.{isRunning,isThinking,isSelectionListActive,
 * isPagerActive,isUnclassifiedActive}` plus a `prompt` object whose `visible` is
 * already `isPromptWaiting && promptData` — there is no separate `isPromptWaiting`
 * on its result. `isPromptWaiting` here is therefore fed from `prompt.visible`
 * and `promptData` from `prompt.data`, which is what makes
 * "waiting but nothing readable" expressible at all: it is a `prompt.visible`
 * whose payload is #1708's / #1725's degraded record rather than an answerable
 * one.
 */
export interface ChatSurfaceLiveState {
  /**
   * A tmux session exists for this pane and is healthy. **Not** "the session is
   * generating" — that is {@link sessionStatus} (Issue #2238).
   *
   * This comment used to say "The session is generating", and that sentence is
   * the whole of #2238: the surface believed it, gated the in-flight bubble on
   * it, and so said "Responding…" for as long as a healthy session existed —
   * forever, on an idle pane, across a full reload. The value comes from
   * `hasSession() + isSessionHealthy()` and has never meant anything else; the
   * terminal surface next to this one reads it correctly, as `isActive` /
   * `disabled` / `isSessionRunning`.
   *
   * Kept on this type because {@link resolveBlockedReason}'s neighbours and the
   * pane's own wiring still describe the session, and because deleting it would
   * hide the distinction rather than record it.
   */
  isRunning?: boolean;
  /**
   * The pane is still performing its initial attach — no `/current-output`
   * answer has been applied yet (Issue #2445).
   *
   * `useTerminalPanePolling` starts every pane at `{ isRunning: false,
   * attaching: true }` and re-initialises both on a worktree / CLI / instance
   * switch, so `isRunning === false` on its own is ALSO the value a pane has
   * before anybody has asked tmux anything. This field is what separates the
   * two, and it is why {@link isChatSessionEnded} insists on an explicit
   * `false` here rather than reading `!attaching`: a caller that has not been
   * updated sends `undefined`, which means "nobody said", and a surface must
   * not tell the reader a session is over on the strength of a default.
   */
  attaching?: boolean;
  /**
   * The merged status verdict, or `undefined` when the caller has none yet
   * (Issue #2238). `'running'` is this surface's ONLY generating signal.
   *
   * Same value, and the same `'idle' | 'ready' | 'running' | 'waiting'` domain,
   * as `PaneTerminalState.sessionStatus`. It is deliberately the same field the
   * server gates the progress publisher on
   * (`current-output-builder.ts`: `payload.isRunning && payload.sessionStatus === 'running'`),
   * so the subscription this surface opens is live exactly while frames are
   * being produced for it.
   */
  sessionStatus?: string;
  /** The CLI is painting a thinking indicator (a narrower wording than isRunning). */
  isThinking?: boolean;
  /** A wait is on screen. See the note above: this is `prompt.visible`. */
  isPromptWaiting?: boolean;
  /**
   * The wait's payload. May be the degraded {@link LivePromptData} member that
   * carries no options (#1708 / #1725) — narrowed here with
   * `derivePromptView` (Issue #3184), so a caller cannot get the distinction wrong.
   */
  promptData?: LivePromptData | null;
  isSelectionListActive?: boolean;
  isPagerActive?: boolean;
  /**
   * A dismiss-only overlay is on the pane (Issue #2369) — its footer offers
   * `Esc to close` and nothing else.
   *
   * `undefined` is NOT `false` here, and the difference is load-bearing: a
   * daemon older than #2369 does not send this field at all. (The two pane
   * components that build this object did not copy it across either, until
   * Issue #2373; they do now.) See {@link resolveBlockedReason}, which falls
   * back to reading the frame when this is absent rather than treating the
   * absence as "no panel".
   */
  isDismissablePanelActive?: boolean;
  isUnclassifiedActive?: boolean;
  /**
   * Epoch ms the agent began launching, while it is still starting (Issue
   * #3179). `undefined` / `null` is "not starting" — including a caller or a
   * server that predates the field.
   *
   * While set, the footer shows "<agent> を起動中…" instead of a dialog card,
   * {@link resolveBlockedReason} answers null whatever else is set, and the
   * in-flight bubble is not drawn — the launch is not a turn.
   */
  startingSince?: number | null;
}

/**
 * Transcript props this surface forwards verbatim (insert / #1121 retry-discard
 * / toast / file paths / per-split search namespace).
 *
 * A pass-through object rather than seven more direct props: the PC split builds
 * one object for its collapsible History column and hands the same value here,
 * so the column and the output surface cannot be given different messages or a
 * different set of callbacks.
 *
 * Issue #2232 narrowed this. The caller's object still carries the History
 * column's filter controls (`showArchived`, `historyDisplayLimit`,
 * `historyUserOnly` and their setters) — a widened object is legal here because
 * excess-property checking does not apply to a variable — but the chat surface
 * no longer renders them: a display-limit select and an archived checkbox are a
 * BROWSER's controls, and this is a conversation. What the reader loses with
 * them is nothing they could act on here; what they must not lose is search,
 * which `ChatTranscript` keeps behind one icon.
 *
 * `messages`, `worktreeId`, `cliToolId` and `className` are omitted on purpose —
 * they are this component's own props and are applied after the spread, so the
 * two can never disagree. `onCollapse` is omitted because collapsing the OUTPUT
 * would leave the split showing nothing at all.
 */
export interface ChatSurfaceHistoryProps {
  onFilePathClick?: (path: string) => void;
  isLoading?: boolean;
  /** Issue #5023: forwarded to `ChatTranscript`. */
  historyReadFailing?: boolean;
  showToast?: ShowToast;
  onInsertToMessage?: (content: string) => void;
  onRetryPending?: (tempId: string, options?: RetryPendingOptions) => void;
  onDiscardPending?: (tempId: string) => void;
  splitIndex?: number;
  /**
   * Issue #2821: forwarded to `ChatTranscript` — draw none of its top-right
   * icon buttons. Only the phone passes it (`MobileTerminalTab`, whose surface
   * pill covers that corner and carries the tool-activity toggle itself).
   */
  hideCornerControls?: boolean;
  /**
   * Issue #2823: forwarded to `ChatTranscript` — open its search on the window
   * event `chat-search-open`. Only the phone passes it (`MobileTerminalTab`).
   */
  openSearchOnWindowEvent?: boolean;
  /** Issue #2823: forwarded to `ChatTranscript` — the top offset class of its top-right strip. */
  searchBarTopClassName?: string;
}

export interface ChatSurfaceProps {
  /**
   * The transcript. On PC this is `usePendingMessages`' merged array, so a
   * just-sent message is already in it as a #1121 pending bubble; on the phone it
   * is `useSplitMessages`, which since #2195 receives every row as a push. Either
   * way this component adds no send path of its own — see {@link dedupeById} for
   * the one guarantee it does make about the array.
   */
  messages: ChatMessage[];
  worktreeId: string;
  /**
   * Issue #2345: `Worktree.path`, forwarded verbatim to `ChatTranscript` so an
   * absolute path in a reply can be turned into the worktree-relative one the
   * file API serves. Omitting it is legal — the transcript then reads the
   * screen's `ChatFileLinkProvider` instead (which is how the PC split, whose
   * prop object this component spreads, gets the same answer).
   */
  worktreePath?: string;
  cliToolId?: CLIToolType;
  /** The agent instance this surface is showing. Published as `data-instance-id`. */
  instanceId?: string;
  live: ChatSurfaceLiveState;
  /** Switches the pane's output half. The banner's secondary button calls this with 'terminal'. */
  onSurfaceModeChange: (mode: SurfaceMode) => void;
  /**
   * The pane's raw frame, for the dialog card (Issue #2254).
   *
   * **`PaneTerminalState.output`, not `realtimeSnippet`.** Both are already in
   * the caller's hand — the polling hook publishes them side by side — and the
   * snippet is the wrong one: it is `lines.slice(-100)` of a 200x1000 pane, and
   * for a codex session that has not yet filled the pane the content sits at the
   * TOP with hundreds of blank rows below it, so the last 100 rows are empty.
   * Measured on the live captures in `tests/fixtures/chat-dialog-card-2254/`;
   * `extractDialogFrameTail` trims the trailing blank run for the same reason.
   *
   * Omitting it is legal and simply means no card — the banner still appears, so
   * a caller that has not been updated degrades to the pre-#2254 behaviour.
   */
  frame?: string;
  /**
   * Refresh the pane after a key is sent, so the card redraws promptly instead
   * of waiting for the next poll. Same callback the footer's key strips take.
   */
  onKeysSent?: () => void;
  /**
   * Phone layout (Issue #2106's vertical budget): a shorter card, scrolling
   * inside itself, so the transcript keeps its rows.
   */
  compact?: boolean;
  history?: ChatSurfaceHistoryProps;
  className?: string;
}

// ============================================================================
// Pure helpers (exported for unit tests)
// ============================================================================

/**
 * Collapse duplicate ids, keeping the FIRST position and the LAST value.
 *
 * The #1121 pending bubble and its server echo are reconciled by
 * `usePendingMessages` before they can ever both be in this array, and #2195's
 * `upsertMessage` matches pushed rows by id — so a duplicate id reaching here is
 * already a bug somewhere upstream. This makes its symptom "the newer copy wins"
 * instead of "the message is on screen twice", which is the difference between an
 * invisible upstream bug and a user watching their own message double.
 *
 * Returns the input array unchanged when there is nothing to collapse, so the
 * memoized `ChatTranscript` is not re-rendered by a fresh array identity on every
 * poll.
 */
export function dedupeById(messages: ChatMessage[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const message of messages) {
    // Map.set on an existing key updates the value and KEEPS the original
    // insertion position, which is exactly first-position / last-value.
    byId.set(message.id, message);
  }
  if (byId.size === messages.length) return messages;
  return Array.from(byId.values());
}

/**
 * Whether the settled row for this turn is already in the transcript (Issue #2199).
 *
 * The swap rule, in one line, and the reason `chat_turn_progress` needs no
 * `done` frame: the row the tool's history writer saves carries the turn's
 * `requestId`, and the progress frames for that same turn carry it as `turnKey`.
 * When both are present the row wins — it is the same text, rendered by the same
 * Markdown path, in the place the reader will scroll back to.
 *
 * Scanned from the END because the settled row is the newest thing in the array
 * in every case this is asked about, and the array is the whole visible history.
 */
export function isTurnSettled(messages: readonly ChatMessage[], turnKey: string): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].requestId === turnKey) return true;
  }
  return false;
}

/**
 * Whether the pane has been ASKED and answered "there is no session" (Issue #2445).
 *
 * Both halves are explicit `false` comparisons and neither is negotiable:
 *
 *  - `attaching === false` is the pane saying it has applied at least one
 *    `/current-output` answer. Before that, `isRunning` is the hook's own
 *    initial `false` — a value nobody measured — and reading it would flash
 *    "the session has ended" across every page load and every instance switch;
 *  - `isRunning === false` is the answer itself. `undefined` is not `false`
 *    here: a caller that has not copied the field across (or a daemon that
 *    does not send it) has said nothing, and nothing is not "dead".
 *
 * Deliberately NOT `sessionStatus`: `'idle'` / `'ready'` / `'waiting'` are all
 * states of a session that EXISTS, and #2238's whole correction was that the
 * two questions are different ones. And deliberately not `TerminalDisplay`'s
 * #842 `hasBeenActive` hysteresis either — that exists to keep a never-started
 * pane from reading as an ended one, and a transcript with rows in it is not a
 * pane that never started.
 */
export function isChatSessionEnded(live: ChatSurfaceLiveState): boolean {
  return live.attaching === false && live.isRunning === false;
}

/**
 * Why this frame needs the dialog card, or `null` when it needs nothing.
 *
 * The four members are the states Epic #2192 decided were terminal-only: arrow-key
 * navigation, a pager, a frame no detector could classify, and a wait whose
 * payload carries no options for the composer's prompt panel to render. Issue
 * #2254 withdrew the "terminal-only" half of that decision — they are now driven
 * from the card this returns the reason for — but the SET is unchanged, and so
 * is the exclusion that matters most: anything else, including a normal
 * answerable prompt, is workable from the composer and must NOT raise a card,
 * because `PromptPanel` / `MobilePromptSheet` are already on screen for it.
 *
 * ## The fifth member, and why it takes the frame (Issue #2369)
 *
 * `dismissablePanel` is a state the set did not have: a screen that WAS read,
 * that offers exactly one key, and whose old answer — the `unclassified` card's
 * hatch plus answer keys — was eighteen buttons for a one-key panel.
 *
 * It is also the only member that CAN be resolved without a server flag, and it
 * keeps that fallback on purpose. `isDismissablePanelActive` is published by
 * `buildCurrentOutput`, carried by both delivery paths, and — since Issue #2373 —
 * copied into this object by both of the components that build it field by field
 * (`TerminalSplitPaneContent`, `MobileTerminalTab`), so the server's verdict is
 * normally what this reads and the frame is normally not consulted at all.
 *
 * The fallback is for the case where it is not: a daemon older than #2369
 * publishes no such field, and its absence arrives here as `undefined`, which
 * means "nobody said" — never "no panel". That is why the expression below is
 * `??` and not `||`: an explicit `false` is an ANSWER, from a server that knows,
 * and it outranks the frame. `frame` is already this component's prop (the card
 * draws it), so reading it costs nothing and shares the detector's own predicate
 * rather than restating it.
 */
export function resolveBlockedReason(
  live: ChatSurfaceLiveState,
  frame?: string | null,
): ChatSurfaceBlockedReason | null {
  // Issue #3179: a launch in progress has no dialog for anybody to drive — the
  // trust screen on it is answered by the launch itself.
  if (typeof live.startingSince === 'number') return null;
  if (live.isPagerActive) return 'pager';
  if (live.isSelectionListActive) return 'selectionList';
  // Issue #2369. `??`, not `||`: an explicit `false` from a server that knows
  // the field is an ANSWER and must not be overridden by a frame read, while
  // `undefined` — a daemon that predates the field — is the absence of one, and
  // the frame is then the only thing that knows.
  //
  // The fallback is the same expression the detector runs
  // (`hasDismissablePanelFooter`, imported from the module the tool rule reads
  // its pattern out of), so the two call sites cannot disagree about what a
  // dismiss-only footer is; what they differ on is only which bytes they have.
  if (live.isDismissablePanelActive ?? hasDismissablePanelFooter(frame)) {
    return 'dismissablePanel';
  }
  if (live.isUnclassifiedActive) return 'unclassified';
  // Issue #3184: "a wait whose payload carries nothing to answer" is the shared
  // view's `unreadable`. Checking `type` alone (`isAnswerablePromptData`) also
  // caught an approval or question answered over the agent's API — whose
  // buttons PromptPanel / MobilePromptSheet are already drawing — and told the
  // user its options could not be read (#3181 seen from this surface). A wait
  // with no payload at all stays unreadable, as before.
  if (live.isPromptWaiting && (derivePromptView(live.promptData)?.kind ?? 'unreadable') === 'unreadable') {
    return 'promptUnreadable';
  }
  return null;
}

/**
 * Is the dialog card drawing `SelectionListKeys` for this state? (Issue #3336)
 *
 * The same three conditions the card renders under: a frame to draw, a tool to
 * send to (`dialogActions`), and the `selectionList` reason. A footer that sits
 * under the chat surface reads this to keep its own copy of a control off the
 * screen while the card is carrying it — opencode's model chords, which
 * `OpencodeQuickKeys` drew a second time below the card's `OpencodeModelKeys`.
 */
export function isChatCardSelectionListOpen(
  live: ChatSurfaceLiveState,
  frame: string | null | undefined,
  cliToolId: string | null | undefined,
): boolean {
  return Boolean(frame) && Boolean(cliToolId) && resolveBlockedReason(live, frame) === 'selectionList';
}

// ============================================================================
// Component
// ============================================================================

export const ChatSurface = memo(function ChatSurface({
  messages,
  worktreeId,
  worktreePath,
  cliToolId,
  instanceId,
  live,
  onSurfaceModeChange,
  frame,
  onKeysSent,
  compact = false,
  history,
  className = '',
}: ChatSurfaceProps) {
  const t = useTranslations('worktree');
  const rootRef = useRef<HTMLDivElement>(null);

  const visibleMessages = useMemo(() => dedupeById(messages), [messages]);

  // Issue #2445: "there is no session behind these rows". Computed once here and
  // handed to the transcript, so the fold, the ended banner and the suppression
  // of the in-flight bubble below are all the SAME verdict rather than three
  // readings of the same two flags.
  const sessionEnded = isChatSessionEnded(live);

  // --------------------------------------------------------------------
  // Follow the tail (Issue #2194 §3)
  // --------------------------------------------------------------------
  // Same discipline as the terminal surface: follow while the reader is at the
  // end, stop the moment they scroll up, and offer one control to come back.
  //
  // `ChatTranscript` also follows on its own, through the virtualizer, which is
  // the only thing that can land on a row whose height has not been measured
  // yet. Both follows aim at the same place, and this one is kept because it
  // works with the transcript mocked and because it is what the jump-to-latest
  // chip's state is derived from.
  const isPinnedRef = useRef(true);
  const prevMessageCountRef = useRef(-1);
  const [hasNewBelow, setHasNewBelow] = useState(false);
  // Issue #2233: the same fact as `isPinnedRef`, in state, because the chip has
  // to re-render on it. The ref stays the one the layout effects read — they run
  // before React has committed a state change made in the same scroll event.
  const [isAtBottom, setIsAtBottom] = useState(true);

  const getScrollContainer = useCallback((): HTMLElement | null => {
    return rootRef.current?.querySelector<HTMLElement>(CHAT_SCROLL_CONTAINER_SELECTOR) ?? null;
  }, []);

  // [#2283] Whether the transcript has published scroll controls — i.e. whether
  // it is drawing a jump FAB of its own. State, not a ref: withdrawing the chip
  // below is a render.
  //
  // The controls themselves are deliberately NOT stored. The only thing this
  // surface would use them for is the chip's jump, and the chip is gone by the
  // time they exist; keeping a copy would be a second, unreachable
  // implementation of "the tail" — which is the duplication this Issue removed.
  const [hasTranscriptControls, setHasTranscriptControls] = useState(false);
  const handleScrollControlsChange = useCallback((controls: ChatTranscriptScrollControls | null) => {
    setHasTranscriptControls(controls !== null);
  }, []);

  const scrollToLatest = useCallback(() => {
    // `scrollTop = scrollHeight` lands short of a virtual list's last row, which
    // is why the FAB that replaced this control jumps through the virtualizer
    // instead (Issue #2283). It is still the right thing HERE: this runs only
    // when the transcript published no controls, so there is no virtualizer to
    // ask and the scroll region's own height is all there is to aim at.
    const container = getScrollContainer();
    if (container) container.scrollTop = container.scrollHeight;
    isPinnedRef.current = true;
    setIsAtBottom(true);
    setHasNewBelow(false);
  }, [getScrollContainer]);

  // The pane mounts synchronously, so one subscription on mount is enough; the
  // container is re-resolved on every message change below in case the transcript
  // remounted (loading → loaded swaps the subtree, not the scroll div).
  useEffect(() => {
    const container = getScrollContainer();
    if (!container) return;
    const onScroll = () => {
      const pinned = isNearBottom({
        scrollTop: container.scrollTop,
        scrollHeight: container.scrollHeight,
        clientHeight: container.clientHeight,
      });
      isPinnedRef.current = pinned;
      setIsAtBottom(pinned);
      if (pinned) setHasNewBelow(false);
    };
    container.addEventListener('scroll', onScroll);
    return () => container.removeEventListener('scroll', onScroll);
  }, [getScrollContainer, history?.isLoading]);

  useLayoutEffect(() => {
    const previous = prevMessageCountRef.current;
    const current = visibleMessages.length;
    prevMessageCountRef.current = current;
    // First render establishes the baseline; arriving at a full history is not
    // "new output" and must not scroll or flag anything.
    if (previous === -1 || current <= previous) return;
    if (isPinnedRef.current) {
      const container = getScrollContainer();
      if (container) container.scrollTop = container.scrollHeight;
      return;
    }
    setHasNewBelow(true);
  }, [visibleMessages.length, getScrollContainer]);

  // --------------------------------------------------------------------
  // The in-flight reply (Issue #2199)
  // --------------------------------------------------------------------
  // Push-only, and gated on the generating verdict so a settled surface holds
  // nothing: there is no `done` frame to clear it with, and the two things that
  // DO end a turn — the settled row and the turn finishing — are both visible
  // here.
  //
  // Issue #2238 moved this gate off `live.isRunning`. `isRunning` is
  // "a healthy tmux session exists", so the subscription was open on every idle
  // pane forever; worse, the same flag gated the bubble below, which is why an
  // idle pane said "Responding…" indefinitely. `'running'` is the verdict the
  // server itself gates `publishChatTurnProgress` on, so this is now open
  // exactly while frames are being produced for it.
  //
  // `live.isRunning` is deliberately NOT ANDed in. It would be redundant — a
  // stopped session publishes `sessionStatus: 'idle'` — and re-admitting it to
  // the generating decision is the exact confusion this Issue exists to remove.
  // Issue #3179: a launch is published as `running` too, and is not a turn.
  const startingSince = typeof live.startingSince === 'number' ? live.startingSince : null;
  const isStarting = startingSince !== null;
  const isGenerating = live.sessionStatus === 'running' && !isStarting;
  const pushedProgress = useChatTurnProgress({
    worktreeId,
    cliToolId,
    instanceId,
    enabled: isGenerating,
  });

  // --------------------------------------------------------------------
  // Ending the hold when the next turn starts (Issue #2248)
  // --------------------------------------------------------------------
  // The hook holds the last body after the turn stops generating, and owns two
  // of the three release conditions itself (`enabled` rising, and the grace
  // period). This is the third: **a row appended to the transcript while a body
  // is held ends the hold.**
  //
  // Two shapes arrive that way and both have to end it. The settled row for the
  // same turn is one, and the swap below already answers it. The other is the
  // user's NEXT message — the reason this exists — because `sessionStatus` does
  // not flip to `running` until the poller's next tick, and until it does the
  // previous turn's paragraph would be sitting UNDERNEATH the message the user
  // just sent, reading as an answer to it.
  //
  // Anchored on the last row's id rather than on the array length: a message
  // being replaced in place (#1121's optimistic row settling into its saved one)
  // is a new row for this purpose, and a re-fetch that returns the same tail is
  // not.
  const lastMessageId = visibleMessages.length
    ? visibleMessages[visibleMessages.length - 1].id
    : null;
  const isHolding = pushedProgress?.settling === true;
  const holdAnchorRef = useRef<{ id: string | null } | null>(null);
  const [isHoldReleased, setIsHoldReleased] = useState(false);

  useEffect(() => {
    if (!isHolding) {
      // Nothing held: re-arm for the next hold rather than leaving a release
      // from the previous turn latched on.
      holdAnchorRef.current = null;
      setIsHoldReleased(false);
      return;
    }
    if (holdAnchorRef.current === null) {
      holdAnchorRef.current = { id: lastMessageId };
      return;
    }
    if (holdAnchorRef.current.id !== lastMessageId) setIsHoldReleased(true);
  }, [isHolding, lastMessageId]);

  // --------------------------------------------------------------------
  // Ending the hold when the SESSION goes away (Issue #2445)
  // --------------------------------------------------------------------
  // The fourth release condition, and the one none of the other three can
  // reach. `useChatTurnProgress` releases a held body when `enabled` RISES and
  // when a row lands past it; a session dying does neither, so a turn that was
  // in flight when the pane went away is still in the hook's hand when the next
  // session comes up — and the memo below stops drawing it only for as long as
  // the pane is observed dead. Without this, starting a new session would
  // re-hang the DEAD one's last paragraph over the new conversation.
  //
  // Recorded as the turn's key rather than as a boolean: the next real turn
  // carries a different `turnKey` (it is the row's `requestId`), so this
  // suppresses exactly the turn that was orphaned and nothing after it.
  const [endedTurnKey, setEndedTurnKey] = useState<string | null>(null);
  useEffect(() => {
    if (sessionEnded && pushedProgress !== null) setEndedTurnKey(pushedProgress.turnKey);
  }, [sessionEnded, pushedProgress]);

  // The swap. Held until the row for this exact turn is in the transcript, which
  // is what keeps the reply from vanishing for the poll it takes the row to
  // arrive, and what keeps it from being on screen twice once it has. Issue
  // #2248 added the third clause: a hold the transcript has moved past; Issue
  // #2445 the fourth: a turn whose session is gone.
  const progress: ChatTurnProgressView | null =
    pushedProgress !== null &&
    pushedProgress.turnKey !== endedTurnKey &&
    !isTurnSettled(visibleMessages, pushedProgress.turnKey) &&
    !(pushedProgress.settling && isHoldReleased)
      ? pushedProgress
      : null;

  // --------------------------------------------------------------------
  // The live tail (Issue #2233)
  // --------------------------------------------------------------------
  // One object covers both cases the surface used to draw separately, because
  // they are one bubble now: a tool that publishes progress fills `body`, and a
  // tool that publishes none (codex / antigravity / vibe-local) supplies only
  // `isThinking` and gets the indicator alone — in the same place, so the
  // stronger case is a superset of the weaker one rather than a second layout.
  //
  // Issue #2232 removed the old `!isAwaitingReply(...)` gate on the indicator,
  // and the reason still holds: `ConversationPairCard` drew its own "Waiting for
  // response…" inside the last pending card and `ChatTranscript` draws none, so
  // gating here would delete the indicator for the commonest case there is —
  // the user sent a message and the agent is answering it.
  //
  // Memoised on the scalars it is built from, not rebuilt per render: a fresh
  // object identity on every poll would re-render the memoized `ChatTranscript`
  // — and re-run its virtualizer — for a turn whose body has not changed.
  const liveTurn = useMemo<ChatTranscriptLiveTurn | null>(() => {
    // Issue #2445. A dead pane produces neither kind of tail, and the held one
    // (#2248) is the dangerous half: it survives the turn that made it, so a
    // session dying mid-hold would leave a paragraph sitting under the reader
    // as if the agent were still finishing it. The hold itself is left alone —
    // `useChatTurnProgress` releases it when `enabled` rises again — so a
    // session coming back does not resurrect the previous instance's bubble.
    if (sessionEnded) return null;
    if (progress !== null) {
      return {
        turnKey: progress.turnKey,
        version: progress.version,
        body: progress.body,
        partial: progress.partial,
        // Issue #2248. A held body is NOT generating, so it carries neither the
        // thinking wording nor — via `settling` — the spinner and "Responding…"
        // that the transcript would otherwise draw under it. Re-creating #2238's
        // "Responding… that never stops" is the specific failure this avoids.
        isThinking: !progress.settling && live.isThinking === true,
        settling: progress.settling,
      };
    }
    // Issue #2238: the generating verdict, not the session-exists flag. This is
    // the branch the bug was reported against — no tool publishes progress on
    // an idle pane, so the surface fell through to here and drew the bare
    // "Responding…" bubble on top of a finished conversation.
    return isGenerating ? { isThinking: live.isThinking === true } : null;
  }, [progress, isGenerating, live.isThinking, sessionEnded]);

  const isLiveTurn = liveTurn !== null;
  // Issue #2248: what the jump-to-latest chip is allowed to claim. A held body
  // is below the reader exactly as a live one is, so the chip still appears —
  // but "still responding" would be a lie about a turn that has stopped.
  const isGeneratingTurn = isLiveTurn && liveTurn.settling !== true;

  // The bubble grows inside the scroll region now, so following it is the same
  // `scrollTop = scrollHeight` every other follow here uses — and only while the
  // reader was already pinned, which is the rule none of them break.
  //
  // [#2283] Except on the FIRST run, which is a MOUNT and not a frame of a live
  // turn. `isPinnedRef` starts true, so this used to fire a write on every
  // mount — against the #1123 fallback or the estimated-height sizer, i.e. a
  // DOM about to be replaced by the virtual list, with nothing re-aiming after
  // the replacement. That write is one half of why the terminal → chat toggle
  // landed near the top of a 208-row transcript; `ChatTranscript`'s tail anchor
  // is what lands the first paint now.
  const hasFollowedLiveTurnRef = useRef(false);
  useLayoutEffect(() => {
    if (!hasFollowedLiveTurnRef.current) {
      hasFollowedLiveTurnRef.current = true;
      return;
    }
    if (!isPinnedRef.current) return;
    const container = getScrollContainer();
    if (container) container.scrollTop = container.scrollHeight;
  }, [progress?.body, isLiveTurn, getScrollContainer]);

  // --------------------------------------------------------------------
  // Live region content
  // --------------------------------------------------------------------
  // Issue #2369: `frame` is handed in so the dismiss-only reading can be made
  // from the pane when the server flag has not reached this object — see
  // `resolveBlockedReason`, which prefers the flag whenever it is present.
  const blockedReason = resolveBlockedReason(live, frame);
  // Issue #3758: read off the same frame the card draws.
  const isTrustConfirmation = useMemo(
    () => blockedReason === 'selectionList' && isTrustConfirmationFrame(frame, cliToolId),
    [blockedReason, frame, cliToolId],
  );

  const handleOpenTerminal = useCallback(() => {
    onSurfaceModeChange('terminal');
  }, [onSurfaceModeChange]);

  // Issue #3179: the starting strip's link. Switching to the terminal surface
  // alone would land on that surface's own starting notice; the reveal is
  // shared, so the pane is what appears.
  const startingScopeKey = sessionStartingScopeKey(worktreeId, instanceId ?? cliToolId ?? '');
  const startingGate = useSessionStartingGate(startingScopeKey, startingSince);
  const handleStartingShowTerminal = useCallback(() => {
    startingGate.revealTerminal();
    onSurfaceModeChange('terminal');
  }, [startingGate, onSurfaceModeChange]);

  // --------------------------------------------------------------------
  // Seeing the key land (Issue #2297)
  // --------------------------------------------------------------------
  // Every control on the card takes `onKeysSent`; this is the one the card
  // actually gets. It calls the caller's refresh twice — once on the hook's own
  // 100 ms tick, and once more after {@link DIALOG_REPAINT_REFRESH_MS}, past the
  // server's second cache drop — because the first capture can beat the TUI's
  // repaint and then sit in the shared 5-second cache for everybody.
  //
  // The timer id is held in a ref and cleared on the next press and on unmount,
  // the same discipline `useKeyPressFeedback` follows and for the same reason:
  // answering the dialog is what unmounts the card that answered it, and a
  // callback that outlives the tree fires against a torn-down jsdom window.
  const repaintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (repaintTimerRef.current !== null) clearTimeout(repaintTimerRef.current);
  }, []);
  const handleDialogKeysSent = useCallback(() => {
    onKeysSent?.();
    if (repaintTimerRef.current !== null) clearTimeout(repaintTimerRef.current);
    repaintTimerRef.current = setTimeout(() => {
      repaintTimerRef.current = null;
      onKeysSent?.();
    }, DIALOG_REPAINT_REFRESH_MS);
  }, [onKeysSent]);

  // How tall the selection list actually is (Issue #2326).
  //
  // The card's height cap is the only thing standing between the picker and
  // the transcript, and #2309 raised it for EVERY selection list. Most of them
  // do not need it: claude's folder-trust list is two options and the phone's
  // own captures are four rows, and a four-row dialog in a 315px box is 187px
  // of transcript spent on whitespace — #2106's budget given away for nothing.
  // So the concession is made on the CONTENT, not on the reason: a list longer
  // than the default cap can show gets the taller box, and one that fits keeps
  // the caps #2106 and #2254 set.
  //
  // The same pure function the card runs, memoised on the same input, so the
  // two cannot disagree about how many rows there are.
  const dialogRowCount = useMemo(
    () =>
      blockedReason === 'selectionList' && frame
        ? extractDialogFrameTail(frame, { selectionList: true }).split('\n').length
        : 0,
    [blockedReason, frame],
  );

  // Issue #3999: a plan review is not a long picker. Its rows are the PLAN —
  // 77 of them on the observed screen — read, not walked with arrows, and the
  // controls under it are what the reviewer must reach. #2326's concession is
  // withdrawn for it; the frame keeps the default caps and scrolls, and the
  // live region's height rule (below) does the rest.
  const isPlanReviewCard = useMemo(
    () =>
      blockedReason === 'selectionList' &&
      offersPlanReviewControls(readSelectionListFrame(frame), cliToolId),
    [blockedReason, frame, cliToolId],
  );

  // --------------------------------------------------------------------
  // The dialog card's controls (Issue #2254)
  // --------------------------------------------------------------------
  // One switch on the SAME reason the banner is worded from, so the sentence the
  // user reads and the buttons they are given can never describe different
  // states. `cliToolId` gates the whole row rather than each control: every one
  // of them posts to `/special-keys`, which needs a tool to resolve the session
  // name and to validate the key against that tool's vocabulary (Issue #2046).
  // A caller with no tool still gets the frame — seeing the dialog is worth
  // something on its own — and no buttons that could not be delivered.
  const dialogActions = useMemo<React.ReactNode>(() => {
    if (blockedReason === null || !cliToolId) return null;
    const keyProps = {
      worktreeId,
      cliToolId,
      instanceId,
      // Issue #2297: the card's refresh, not the caller's raw one.
      onKeysSent: handleDialogKeysSent,
    };
    switch (blockedReason) {
      // A pager and a selection list are both driven by a MOVING HIGHLIGHT, so
      // the verb is a direction and the control is the arrow pad. `showPagerKeys`
      // adds PgUp/PgDn/Home/End/q for the pager, exactly as the footer does.
      case 'pager':
        return <NavigationButtons {...keyProps} showPagerKeys />;
      // Issue #2297 / #3305. What a selection list gets is decided off the very
      // frame the card is drawing — never off `cliToolId` alone, because a tool
      // id cannot tell claude's `/model` (Enter writes ~/.claude/settings.json)
      // from claude's trust dialog (Enter confirms) — and it is decided in ONE
      // place, `resolveSelectionListOps`, which the terminal surface's pads
      // read too. Nothing is chosen here: a control added for a selection list
      // belongs in `SelectionListKeys`, where both surfaces get it.
      case 'selectionList':
        return <SelectionListKeys {...keyProps} frame={frame} surface="chat" compact={compact} />;
      // Issue #2369. The footer named the one key that leaves, so that is the
      // whole control. Not `TerminalEscapeHatch` with its arrows hidden and not
      // `PromptAnswerKeys` alongside it: on a read-only panel every other key is
      // either inert or a character queued for whatever takes focus when the
      // panel goes away, and the eighteen-button card this replaces is the
      // defect the Issue was raised about.
      case 'dismissablePanel':
        return <DismissPanelKeys {...keyProps} />;
      // Nobody could classify the frame, so nobody can promise it has a
      // highlight to move OR a numbered list to answer. Both pads are offered:
      // the hatch for an overlay that navigates (claude's `/help` tabs), the
      // answer keys for one that asks (#2254 §B's "the yes/no in an unclassified
      // frame"). Deliberately NOT folded into `TerminalEscapeHatch` itself,
      // which is also mounted in the PC footer and on the phone's terminal tab
      // where the vertical budget (#2131 / #2106) is already spoken for.
      case 'unclassified':
        return (
          <div className="space-y-2">
            <TerminalEscapeHatch {...keyProps} />
            <PromptAnswerKeys {...keyProps} />
          </div>
        );
      // A wait IS on screen and its payload carried no options (#1708 / #1725).
      // The answer is a character, and the card above shows which one — the
      // pairing is the point, because `respond <id> yes` is not resolved
      // semantically on a numbered dialog (#1681): Enter takes whatever the CLI
      // highlighted, so a "no" can land as an approval.
      case 'promptUnreadable':
        return (
          <div className="space-y-2">
            <p
              data-testid="chat-surface-unreadable-hint"
              className="text-xs text-muted-foreground"
            >
              {t('chatSurface.unreadableHint')}
            </p>
            <PromptAnswerKeys {...keyProps} />
          </div>
        );
    }
  }, [
    blockedReason,
    cliToolId,
    worktreeId,
    instanceId,
    handleDialogKeysSent,
    frame,
    compact,
    t,
  ]);

  const historyProps = history ?? {};

  // Issue #2377: the system line for a delegation this session is part of.
  //
  // A STRIP rather than a transcript row, and the two are deliberately both
  // there: the durable "delegated / replied" lines are `chat_messages` rows the
  // server writes (the #2357 mechanism), so they scroll away with the
  // conversation they belong to, while this says what is true RIGHT NOW and
  // follows the ledger. Absent whenever nothing is open, which is the normal
  // case — the phone's vertical budget (#2106) is not spent on a delegation
  // that does not exist.
  const relays = useSessionRelays(worktreeId);
  const relayInstanceId = instanceId ?? cliToolId ?? null;
  const relayStrip = useMemo(() => {
    if (!relayInstanceId) return null;
    return resolveRelayStrip(
      resolveRelayBadges({
        owed: relays.owedBy(relayInstanceId),
        awaiting: relays.awaitedBy(relayInstanceId),
        // Issue #4082: a held delivery to this session outranks the rest.
        held: relays.heldFor(relayInstanceId),
        // Issue #4193: an expiry notice to this session stopped on its dialog.
        closedBlocked: relays.closedBlockedFor(relayInstanceId),
        // The other end is normally another worktree, whose roster this surface
        // has never read, so the id qualified by its worktree is the honest
        // name — the same rule the relay header itself follows.
        aliasOf: (endpoint) =>
          endpoint.worktreeId === worktreeId
            ? endpoint.instanceId
            : `${endpoint.instanceId} @ ${endpoint.worktreeId}`,
      }),
    );
  }, [relays, relayInstanceId, worktreeId]);

  return (
    <div
      ref={rootRef}
      data-testid="chat-surface"
      data-instance-id={instanceId ?? cliToolId}
      className={[
        'flex h-full min-h-0 w-full flex-col overflow-hidden bg-surface text-surface-foreground',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {/* Issue #2377: the relay strip. Above the transcript because it is a
          statement about the SESSION rather than about the conversation, and
          `shrink-0` for the same reason the footer live region is. */}
      {relayStrip && (
        <div
          data-testid="chat-surface-relay"
          data-relay-tone={relayStrip.tone}
          role="status"
          className={`flex shrink-0 items-center gap-1.5 border-b border-border px-3 py-1 text-xs ${
            relayToneNeedsAttention(relayStrip.tone)
              ? 'bg-warning-subtle text-warning-foreground'
              : 'bg-surface-2 text-muted-foreground'
          }`}
        >
          <Forward size={12} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            {t(`relay.${relayStrip.key}`, relayStrip.params)}
          </span>
        </div>
      )}

      {/* Transcript. `relative` so the jump-to-latest chip can float over its
          bottom edge instead of taking height from it — the phone's terminal tab
          has ~33px of vertical budget (Issue #2106) and this surface shares it. */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <ChatTranscript
          {...historyProps}
          messages={visibleMessages}
          worktreeId={worktreeId}
          worktreePath={worktreePath}
          cliToolId={cliToolId}
          liveTurn={liveTurn}
          instanceId={instanceId}
          // Issue #2445: the verdict, not the flags. The transcript is what
          // folds the previous session's rows and draws the ended banner,
          // because both are decisions about which ROWS are on screen.
          sessionEnded={sessionEnded}
          // Issue #4503: a send whose outcome is unknown is checked on the terminal — this surface's
          // own way there (the PC split, the phone's tab and the `/sessions` tile all switch).
          onCheckTerminal={handleOpenTerminal}
          onScrollControlsChange={handleScrollControlsChange}
          className="h-full"
        />
        {/* The chip. It is also the answer to what Issue #2233 gave up: the live
            bubble is in the transcript's flow, so scrolling up carries it off
            screen. While a turn is live and the reader is not at the end, the
            chip wears the spinner and says so in its accessible name, which is
            the one place "still running, below you" can be stated without
            pinning a second copy of the reply to the viewport.

            Issue #2248: a HELD body is below the reader in the same way, so the
            chip still offers the way back — with the plain arrow, because the
            turn it belongs to has already stopped. */}
        {/* [#2283] Withdrawn as soon as the transcript publishes scroll
            controls: it is drawing its own FAB then, and it can put the reader
            on the last ROW rather than at an estimated height. What is left
            here is the way back for a transcript that publishes nothing. */}
        {!hasTranscriptControls && (hasNewBelow || (isLiveTurn && !isAtBottom)) && (
          <button
            type="button"
            data-testid="chat-surface-new-messages"
            data-generating={isGeneratingTurn ? 'true' : undefined}
            onClick={scrollToLatest}
            aria-label={isGeneratingTurn ? t('chatSurface.jumpToLatestGenerating') : undefined}
            className="absolute bottom-3 left-1/2 z-10 flex min-h-[36px] -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-surface-2 px-3 py-1.5 text-xs font-medium text-foreground shadow-lg transition-colors hover:bg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-ring touch-manipulation"
          >
            {isGeneratingTurn ? (
              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            ) : (
              <ArrowDown size={14} aria-hidden="true" />
            )}
            {t('chatSurface.jumpToLatest')}
          </button>
        )}
      </div>

      {/* The footer live region (Issue #2233): the banner, and — since Issue
          #2254 — the dialog card under it. The generating indicator and the
          in-flight body are NOT here; they moved into the transcript's tail.

          This strip is `shrink-0`, so on the phone every pixel it takes comes out
          of the transcript (Issue #2106's budget); it is not rendered at all when
          there is no reason to raise, and the card inside it caps its own height
          and scrolls rather than growing with the frame.

          It is also OUTSIDE the transcript's scroll region, which is what keeps
          #2233's follow-the-tail and the jump-to-latest chip untouched: the chip
          floats `absolute … z-10` inside the `relative` transcript box above,
          and this is a flex sibling below that box, so the two cannot overlap
          however tall the card gets. */}
      {/* Issue #3179: the launch, in the footer where a dialog card would sit.
          Not gated on the reveal: the transcript is what this surface shows, so
          there is no pane here for the notice to stand in for. */}
      {startingSince !== null && cliToolId ? (
        <div
          data-testid="chat-surface-starting"
          className="flex shrink-0 flex-col gap-2 border-t border-border bg-surface px-3 py-2"
        >
          <SessionStartingNotice
            cliToolId={cliToolId}
            startingSince={startingSince}
            onShowTerminal={handleStartingShowTerminal}
            variant="strip"
          />
        </div>
      ) : null}
      {/* Issue #3999: the live region's height rule for a plan review. The
          region is `shrink-0` under an `overflow-hidden` surface, so a card
          taller than the surface is simply cut off at the bottom — the plan
          review's Approve with it (412x892: 653px of live region in a 556px
          surface). On a plan review it may shrink instead (`min-h-0`): the
          transcript above goes first (it is `flex-1` from a zero basis), then
          the frame, the banner and the arrow pad (`ChatDialogCard`'s frame
          slot documents the weights), then the comment editor; the buttons
          keep their height. `overflow-y-auto` is the floor for a surface too
          short even for those — the region scrolls rather than clipping. The
          surface keeps its `overflow-hidden`: it is what stops the region
          painting over its neighbours. Every other reason keeps the
          `shrink-0` region #2194 / #2233 pinned. */}
      {blockedReason !== null && (
        <div
          data-testid="chat-surface-live"
          role="group"
          aria-label={t('chatSurface.liveRegionLabel')}
          className={`flex flex-col border-t border-border bg-surface px-3 py-2 ${
            isPlanReviewCard ? 'min-h-0 gap-1.5 overflow-y-auto' : 'shrink-0 gap-2'
          }`}
        >
          {/* Issue #3999: on a plan review the banner yields with the frame
              and the arrow pad (`shrink-[100000]`, see `ChatDialogCard`'s
              frame slot) — before the comment box and the buttons. Everywhere
              else it keeps its height. */}
          <div
            data-testid="chat-surface-terminal-banner"
            data-reason={blockedReason}
            data-trust-confirmation={isTrustConfirmation ? 'true' : undefined}
            role="status"
            aria-label={t('chatSurface.bannerLabel')}
            className={`flex flex-wrap items-center gap-2 rounded-lg border border-warning-border bg-warning-subtle px-2 py-1.5${
              isPlanReviewCard ? ' min-h-0 shrink-[100000] overflow-y-auto' : ''
            }`}
          >
            <span className="min-w-0 flex-1 text-xs text-foreground">
              {t(isTrustConfirmation ? TRUST_CONFIRMATION_REASON_KEY : BLOCKED_REASON_KEY[blockedReason])}
            </span>
            {/* Issue #2254 demoted this from "the only thing you can do" to a
                secondary way out: the dialog is answerable right here now, and
                the terminal is still there for anyone who wants the whole pane
                (scrollback, search, a frame the card's 12–20 rows cut off). */}
            <button
              type="button"
              data-testid="chat-surface-open-terminal"
              onClick={handleOpenTerminal}
              className="flex min-h-[32px] shrink-0 items-center gap-1 rounded-md border border-warning-border bg-surface px-2 py-1 text-xs font-medium text-warning-foreground transition-colors hover:bg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-ring touch-manipulation"
            >
              <TerminalSquare size={14} aria-hidden="true" />
              {t('chatSurface.openTerminal')}
            </button>
          </div>
          {frame ? (
            <ChatDialogCard
              frame={frame}
              reason={blockedReason}
              // Issue #2106: the phone gets the low end of the Issue's 12–20 row
              // window and a shorter box, so the card cannot eat the transcript.
              // Issue #2309: a selection list ignores this on both platforms — see
              // `ChatDialogCard` / `DialogFrameTailOptions.selectionList`.
              maxLines={compact ? 12 : undefined}
              // Issue #2309: a selection list is real scrollable content, not a
              // dozen rows that fit whole, so its box is not the 12–20 row one.
              //
              // Issue #2326 measured what #2309's fixed caps cost the surface,
              // and corrected BOTH of them:
              //
              //  - the PC's `max-h-[28rem]` is 448px of an 800px split, and with
              //    the banner and the arrow pad around it the live region took
              //    ~560px — the transcript underneath was left about 60px, i.e.
              //    no readable chat at all while a picker was open;
              //  - the phone's `max-h-32` is 128px, about eight rows, well
              //    below what a 76-row picker walked with arrows needs.
              //    #2106's vertical budget is conceded here, and only for a
              //    list long enough to need it.
              //
              // `vh` rather than `rem` because the thing the card competes with
              // is the viewport-tall split, which a fixed cap cannot see. 35vh
              // is 315px on the UAT's 1440x900 window: 21 rows of picker, which
              // the highlight follow scrolls within, and about nine rows of
              // chat still under it once the 112px of live-region chrome and
              // the composer are counted.
              //
              // Gated on `dialogRowCount` rather than on the reason, so the
              // budget is conceded only where it buys something — see that
              // memo. Everything else keeps the caps #2106 and #2254 set.
              //
              // Issue #3999: never for a plan review — see `isPlanReviewCard`.
              maxHeightClassName={
                dialogRowCount > SELECTION_LIST_TALL_CARD_MIN_ROWS && !isPlanReviewCard
                  ? 'max-h-[35vh]'
                  : compact
                    ? 'max-h-32'
                    : 'max-h-64'
              }
              actions={dialogActions}
              // Issue #3999: rank the card's parts with the banner (above).
              flattenIntoParent={isPlanReviewCard}
            />
          ) : null}
        </div>
      )}
    </div>
  );
});

export default ChatSurface;
