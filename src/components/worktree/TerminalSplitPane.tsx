/**
 * TerminalSplitPane Component (Issue #728, instance-keyed in Issue #869)
 *
 * Single split within `TerminalSplitContainer`. Renders:
 *  - Header: agent-instance selector (with "other-split-uses" excluded) +
 *    output-surface toggle (Issue #2193, labelled "Terminal" / "Chat" since
 *    Issue #3514) + terminal-search button (Issue #47) + maximize / restore
 *    toggle (Issue #2261) + a "…" menu gathering maximize / search / end
 *    session (Issue #3514). The selected split carries an accent frame.
 *    Issue #3592: a fixed 30px row — and with ONE split there is none: the
 *    same controls are portalled into the action bar's slots
 *    (`SplitPaneHeaderControls`), where an empty session note also gets a
 *    small edit entry and the selector carries the model / cost as a tooltip
 *    (the split's maximize icon stays out: the bar has its own).
 *  - Body: caller-supplied terminal content (TerminalDisplay).
 *  - Footer: caller-supplied navigation / prompt / message input.
 *
 * Issue #869: the split is identified by an agent `instanceId` (so two
 * instances of the same CLI tool can each occupy a split). The selector lists
 * the worktree's instances by their alias (`getInstanceLabel`); switching the
 * selector swaps the instance backing this split.
 *
 * `role="region"` + `aria-label="Terminal split N"` for a11y. The pane is
 * intentionally presentational: state ownership lives in the parent.
 */

'use client';

import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  StickyNote,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { useTranslations } from 'next-intl';
import {
  getInstanceLabel,
  type AgentInstance,
  type CLIToolType,
} from '@/lib/cli-tools/types';
import { DEFAULT_SURFACE_MODE, type SurfaceMode } from '@/types/ui-state';
import { StatusDot, type StatusDotStatus } from '@/components/ui/StatusDot';
import {
  UNCLASSIFIED_STATUS_DOT_CLASS,
  UNCLASSIFIED_STATUS_LABEL_KEY,
  resolveUnclassifiedDot,
} from '@/components/sidebar/BranchStatusIndicator';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/DropdownMenu';
import { useOptionalWorktreesCacheContext } from '@/components/providers/WorktreesCacheProvider';
import { useHandoffPageOwner } from '@/hooks/useHandoffPageOwner';
import {
  beginHandoffPageOperation,
  fetchForHandoffPage,
  handoffPageOperationOptions,
  isHandoffPageOperationRefused,
  type HandoffPageOperation,
} from '@/lib/handoff/page-owner';
import { formatSessionNoteTimestamp } from '@/lib/date-utils';
import { dispatchTerminalSearchOpen } from '@/lib/terminal-search-event';
import { formatConfirmedTime, useDrawsHeldTime } from '@/lib/utils/held-status-time';
import { useSplitHeaderSlots } from './SplitPaneHeaderControls';
import { FIT_MIN_WIDTH_ATTR } from '@/hooks/useDesktopHeaderFit';
import { useSplitHeaderFit } from '@/hooks/useSplitHeaderFit';
import { SplitActionControls } from './terminal-split-pane/SplitActionControls';
import { resolveSelectorTitle } from './terminal-split-pane/resolve-selector-title';
import { SplitSessionChips } from './terminal-split-pane/SplitSessionChips';
import { useSplitDragDrop } from './terminal-split-pane/useTerminalSplitDragDrop';
import { useBarNotePosition } from './terminal-split-pane/use-bar-note-position';

/**
 * Issue #786 / #869: dedicated MIME so the drag payload never collides with
 * file/text drags. The payload carries the agent `instanceId` (Issue #869,
 * previously a bare CLI tool id).
 */
export const AGENT_INSTANCE_DND_MIME = 'application/x-commandmate-agent-instance';

// ---------------------------------------------------------------------------
// Session notes (Issue #2427)
// ---------------------------------------------------------------------------
//
// A one-line memo the operator keeps beside a session — "#2427 の DB 層",
// "レビュー待ち" — rewritten every time they hand that session a new
// instruction. It exists because a four-way split shows four headers that all
// read `claude`, and the pane three scrollbacks deep answers nothing.
//
// It is NOT an alias. Since Issue #2376 an alias is a RESOLUTION key
// (`--instance レビュー担当` finds the roster row through it), so an alias
// decides where the next `send` lands. A note is read by human eyes only:
// nothing in `/resolve-target` or `resolveInstanceCliTool` can see this value,
// which is what makes it safe to rewrite hourly.
//
// ## Why the note is read from the app-wide list cache rather than a prop
//
// This pane is presentational and everything else it renders arrives as a prop.
// The note cannot: `TerminalSplitContainer` composes this component's props, and
// the phone's equivalent (`MobileTerminalTab`) is handed ONE frozen object built
// by `MobileContent`. The list cache is the seam both surfaces already share —
// `MobileTerminalTab`'s `useCachedAgentModelLabel` reads the model out of the
// same place — and it is a poll every client already pays for, which is also how
// a note edited in another browser reaches this one (the Issue's last acceptance
// condition). No provider above (every pre-#2427 test of this pane) yields null,
// and null renders nothing.

/**
 * Longest note the editor accepts, in UTF-16 units (`maxLength`).
 *
 * A convenience mirror of `MAX_SESSION_NOTE_LENGTH` in
 * `@/lib/db/agent-instances-db`, which is the enforcement — the route is
 * reachable without this UI, and the server counts CODE POINTS while
 * `maxLength` counts UTF-16 units. The two agree on every note that is not
 * mostly emoji, and where they disagree this one is the stricter, so the input
 * can never compose a note the server would refuse. Pinned to the server's
 * constant by `TerminalSplitPane-session-note-2427.test.tsx`.
 */
export const SESSION_NOTE_MAX_LENGTH = 100;

/**
 * Window event that asks the mounted note editor to open (Issue #2427).
 *
 * The phone's edit entry point is a row in `MobileTerminalActionsSheet`, which
 * is rendered by `WorktreeDetailRefactored` beside the tab rather than inside
 * it — so the sheet knows neither the worktree nor the active instance. This is
 * the same escape hatch the terminal search already uses from this very header
 * (`terminal-search-open`): the sheet raises the intent, and the component that
 * holds the target listens. `MobileTerminalTab` is the listener.
 */
export const SESSION_NOTE_OPEN_EVENT = 'session-note-open';

/** Issue #3592: the note editor's width when it floats under the action bar (w-72). */
const BAR_NOTE_EDITOR_WIDTH = 288;

/**
 * Issue #3615: the narrowest the agent's name may be clipped to in the action
 * bar before the controls fold behind "…" — about 7 characters of the
 * selector's 12px text ("Claude" measures 39px). Narrower, it read as "C".
 * Issue #3631: also the floor of the name in each split's 30px title bar.
 */
const BAR_SESSION_LABEL_MIN_WIDTH = 48;
/** Issue #5027: the title bar's width (px) from which it draws the confirmation time. */
const SPLIT_HEADER_HELD_TIME_MIN_PX = 480;
/**
 * Issue #4873 r4: the title bar's own controls answer to the measured row,
 * not fixed container thresholds. In the title bar the name span stays a
 * single-line ellipsis (line clamp + overflow-wrap:anywhere lets its
 * min-content shrink to the inline #3631 floor while the button keeps its
 * automatic minimum and can still grow to `max-w-[12rem]` when there is room).
 * Hidden operations are `display:none` on their button/wrapper so they leave
 * no invisible tab stop and their width returns to the chips.
 */
const SELECTOR_LABEL_FIT_STYLE: React.CSSProperties = {
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 1,
  overflowWrap: 'anywhere',
  whiteSpace: 'normal',
  wordBreak: 'break-all',
};
const HEADER_HIDDEN_NOTE_CLASS = '[&_[data-testid^=split-session-note-]]:hidden';
const HEADER_HIDDEN_ROLE_RESTART_CLASS =
  '[&_[data-testid^=split-role-restart-]]:hidden';

/**
 * Issue #3651: the lone split's row of controls in the action bar. One line
 * on the bar; inside the "…" panel (the container marks the slot, a
 * `group/bar-session`, with `data-folded="true"`) it wraps, so in a panel
 * capped from the body (~272px at 768px with a 480px sidebar) Terminal / Chat,
 * the note and its time, End and the name do not overrun one another.
 */
const BAR_SESSION_ROW_CLASS =
  'relative flex min-w-0 items-center gap-1.5 group-data-[folded=true]/bar-session:flex-wrap';
/** Issue #3592: how close to the viewport's edges that editor may come. */
const BAR_NOTE_EDITOR_MARGIN = 8;

/** One session's note, as `GET /api/worktrees` carries it (Issue #2427). */
export interface SessionNoteValue {
  /** The memo itself; never empty — a cleared note is absence, not `''`. */
  text: string;
  /** Epoch ms it was last written, rendered beside it. */
  updatedAt: number;
  /**
   * Issue #4221: the row's version, sent back as `baseVersion`. Absent from a server
   * older than v66, and then nothing is sent.
   */
  version?: number;
}

/** Issue #4221: why a save did not land. */
export type SessionNoteSaveFailure = 'rejected' | 'conflict' | 'failed';

/**
 * Issue #4221: what {@link SessionNoteHandle.save} settles to.
 *
 * Issue #4398 (a2): `not-sent` — the page's gate refused the save (another entry of the page took a 401):
 * nothing was sent and nothing is to be told. Not a failure: no reason is shown and the editor is not opened
 * again; the draft is kept for the next open (`baseVersion`: the version it names).
 */
export type SessionNoteSaveResult =
  | { ok: true }
  | { ok: false; reason: 'not-sent'; baseVersion: number | undefined }
  | {
      ok: false;
      reason: SessionNoteSaveFailure;
      /**
       * The version the next save of this draft names (2nd review P2-1): the one the
       * edit started from after a 400 or a failed request, and after a 409 the one
       * the server holds now (0: no row), which the conflict was shown against.
       */
      baseVersion: number | undefined;
    };

/**
 * Issue #4221 (2nd review 1): a draft the server refused, waiting for the phone's
 * editor to open again.
 *
 * The phone's editor (`MobileTerminalTabSessionNote`) closes the moment Enter is
 * pressed and holds its text itself, so a refused draft would go with it. The hook
 * leaves the draft here and raises {@link SESSION_NOTE_OPEN_EVENT}; the editor
 * opens again and {@link SessionNoteInput}, holding its own value, starts from the
 * draft and shows why. One slot: there is one phone editor.
 */
interface NoteTarget {
  worktreeId: string;
  instanceId: string;
}

interface PendingNoteReopen extends NoteTarget {
  draft: string;
  /** Issue #4398 (a2): null — a draft the page's gate did not send, kept without a reason (and without the event). */
  reason: SessionNoteSaveFailure | null;
  /** What the reopened editor's next save names (see {@link SessionNoteSaveResult}). */
  baseVersion: number | undefined;
}

const sameTarget = (a: NoteTarget | null, b: NoteTarget | null): boolean =>
  a !== null && b !== null && a.worktreeId === b.worktreeId && a.instanceId === b.instanceId;

let pendingNoteReopen: PendingNoteReopen | null = null;

/**
 * Issue #4221 (review P2-2・P2-3): the session the phone's editor is on now, and the
 * version its note had, kept by the phone's hook (`reopenOnFailure`). A refused
 * draft is handed back only to the session it was typed for, and the editor's
 * `baseVersion` is the version it was opened on, not the one a CLI write moved the
 * list to while typing.
 */
let phoneNoteTarget: (NoteTarget & { version: number | undefined }) | null = null;
/** The version the phone's open editor started from (or, reopened, the one its draft names); null when none is open. */
let phoneNoteEditBase: (NoteTarget & { version: number | undefined }) | null = null;

function peekPendingNoteReopen(): PendingNoteReopen | null {
  return pendingNoteReopen && sameTarget(pendingNoteReopen, phoneNoteTarget) ? pendingNoteReopen : null;
}

function clearPendingNoteReopen(entry: PendingNoteReopen): void {
  if (pendingNoteReopen === entry) pendingNoteReopen = null;
}

/**
 * The version a 409 says the server holds: `current.version`, 0 when it holds no
 * row. An answer without it keeps the failed save's version, which stays a conflict
 * rather than writing over something unseen.
 */
async function conflictVersion(
  response: { json?: () => Promise<unknown> },
  fallback: number | undefined,
): Promise<number | undefined> {
  try {
    const body = (await response.json?.()) as { current?: { version?: unknown } | null } | undefined;
    if (!body || !('current' in body)) return fallback;
    if (body.current === null) return 0;
    return typeof body.current?.version === 'number' ? body.current.version : fallback;
  } catch {
    return fallback;
  }
}

/** For tests: forget what the phone's editor left behind. */
export function resetSessionNoteHandoffForTests(): void {
  pendingNoteReopen = null;
  phoneNoteTarget = null;
  phoneNoteEditBase = null;
}

/** The i18n key under `worktree.sessionNote` that explains a failure. */
export function sessionNoteFailureKey(reason: SessionNoteSaveFailure): string {
  return reason === 'rejected' ? 'sessionNote.rejected' : reason === 'conflict' ? 'sessionNote.conflict' : 'sessionNote.failed';
}

/**
 * The per-worktree map the list route attaches (Issue #2427).
 *
 * Read structurally rather than off `Worktree`: the field is transported by one
 * route and read by two panes, and every other surface that holds a `Worktree`
 * (the sidebar, Review, the command palette) has no use for it. The values are
 * typed as `unknown` because they crossed a network boundary — a stale client
 * against a newer server is the ordinary case for a page nobody reloaded.
 */
interface WorktreeWithSessionNotes {
  id: string;
  sessionNotes?: Record<string, { text?: unknown; updatedAt?: unknown; version?: unknown } | undefined>;
}

/**
 * Pull one instance's note out of the cached list, or null when there is none.
 *
 * An empty `text` is treated as absent, so a server that ever stored `''`
 * renders the same nothing a missing row does.
 */
function readSessionNote(
  worktrees: readonly { id: string }[] | undefined,
  worktreeId: string,
  instanceId: string,
): SessionNoteValue | null {
  const worktree = worktrees?.find((entry) => entry.id === worktreeId) as
    | WorktreeWithSessionNotes
    | undefined;
  const raw = worktree?.sessionNotes?.[instanceId];
  if (!raw || typeof raw.text !== 'string' || raw.text.length === 0) return null;
  return {
    text: raw.text,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    ...(typeof raw.version === 'number' ? { version: raw.version } : {}),
  };
}

/**
 * Fold what was typed into the single line the server will store.
 *
 * A weaker copy of the server's `normalizeSessionNoteText` on purpose: this one
 * only collapses whitespace, because an `<input type="text">` cannot contain a
 * newline in the first place and the control characters the server strips cannot
 * be typed into one. Its job is to make the OPTIMISTIC value equal to the value
 * the poll will bring back, so the override below settles instead of flickering.
 */
export function normalizeSessionNoteInput(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/** What {@link useSessionNote} hands a surface. */
export interface SessionNoteHandle {
  /** The note to render, or null when this session has none. */
  note: SessionNoteValue | null;
  /**
   * Write (or, with an empty string, clear) the note. Never rejects; settles to
   * whether it landed (Issue #4221: a refused or stale write keeps the draft).
   *
   * `edit.baseVersion` is the version the edit started from (review P2-2); left
   * out, the phone's open editor's, else the list's latest.
   *
   * Issue #4398 (a2): `operation` is the press's token (`beginHandoffPageOperation`) when the caller took
   * it at the press; left out, the save is the press and takes it itself. Sent through the page's gate.
   */
  save: (
    text: string,
    edit?: { baseVersion: number | undefined },
    operation?: HandoffPageOperation,
  ) => Promise<SessionNoteSaveResult>;
}

/** Issue #4221: how a surface wants a failed save handed back. */
export interface UseSessionNoteOptions {
  /**
   * Leave a failed draft for the phone's editor and ask it to open again (the
   * default: the phone's editor holds its own text). The PC split keeps the draft
   * itself and passes false.
   */
  reopenOnFailure?: boolean;
}

/**
 * The note for one session, and the way to change it (Issue #2427).
 *
 * Reads the app-wide list cache and writes through the narrow endpoint, then
 * asks the cache to re-read so every other surface of this browser agrees at
 * once rather than at the next poll (20-60s with a live socket).
 *
 * ## The override
 *
 * A write is shown immediately and held until the list confirms it. Without that
 * the note would visibly revert for as long as the poll takes — the cache is the
 * only reader, and it has not heard yet.
 *
 * It is released on EITHER of two signals, and the second one is the one that is
 * easy to miss: the cached value agreeing with what was written, or the cached
 * value having moved off what it held when the write started. Without the
 * second, a note somebody else changed in the same second as this write would
 * never match, and this browser would keep showing its own memo — a private
 * truth nothing could dislodge — until the pane was switched or written again.
 */
export function useSessionNote(
  worktreeId: string,
  instanceId: string,
  options: UseSessionNoteOptions = {},
): SessionNoteHandle {
  const reopenOnFailure = options.reopenOnFailure ?? true;
  const cache = useOptionalWorktreesCacheContext();
  const worktrees = cache?.worktrees;
  const refresh = cache?.refresh;
  // Issue #4398 (a2): the worktree page's registration holder (none outside a worktree page).
  const handoffOwner = useHandoffPageOwner();

  const stored = useMemo(
    () => readSessionNote(worktrees, worktreeId, instanceId),
    [worktrees, worktreeId, instanceId],
  );

  // Issue #4221 (review P2-3): the session this hook is on now, read when a save
  // settles. A save for A that fails after the switch to B must not open B's editor.
  const targetRef = useRef<NoteTarget | null>({ worktreeId, instanceId });
  targetRef.current = { worktreeId, instanceId };
  const storedVersion = stored?.version;
  useEffect(() => {
    if (!reopenOnFailure) return;
    const mine = { worktreeId, instanceId, version: storedVersion };
    phoneNoteTarget = mine;
    // 2nd review P2-2: a hook that is gone (the phone's history tab unmounts the
    // terminal) is nobody's receiver any more; a late failure of its save must not
    // open the editor of whatever session the next hook is on.
    return () => {
      if (phoneNoteTarget === mine) phoneNoteTarget = null;
    };
  }, [reopenOnFailure, worktreeId, instanceId, storedVersion]);
  useEffect(() => {
    return () => {
      targetRef.current = null;
    };
  }, []);

  // `value: null` means "this session has no note"; the outer null means "no
  // write of ours is in flight", which is why this is not just `SessionNoteValue
  // | null`. `base` is what the list held when the write started — see the
  // release rule in the doc comment.
  const [override, setOverride] = useState<{
    value: SessionNoteValue | null;
    base: SessionNoteValue | null;
  } | null>(null);

  // A different session is a different note: never show one instance's memo
  // while the cache still holds another's.
  useEffect(() => {
    setOverride(null);
  }, [worktreeId, instanceId]);

  useEffect(() => {
    if (override === null) return;
    // Our write landed. The server's `updatedAt` is not the optimistic one, so
    // the text is what is compared.
    const landed =
      override.value === null
        ? stored === null
        : stored !== null && stored.text === override.value.text;
    // Or the list moved off what it held when the write started, which means
    // somebody else's write is now the truth even though it is not ours.
    const moved =
      stored?.text !== override.base?.text || stored?.updatedAt !== override.base?.updatedAt;
    if (landed || moved) setOverride(null);
  }, [override, stored]);

  const save = useCallback(
    async (
      raw: string,
      edit?: { baseVersion: number | undefined },
      operation?: HandoffPageOperation,
    ): Promise<SessionNoteSaveResult> => {
      const text = normalizeSessionNoteInput(raw);
      if (Array.from(text).length > SESSION_NOTE_MAX_LENGTH) {
        return { ok: false, reason: 'rejected', baseVersion: edit ? edit.baseVersion : stored?.version };
      }
      // Issue #4221: name the version this edit started from, so a write somebody
      // (or an agent's `mem now`) made meanwhile is reported rather than overwritten.
      // The version is the one the edit started from (review P2-2): the caller's,
      // or the phone's open editor's; the list's latest only when neither is known.
      const target: NoteTarget = { worktreeId, instanceId };
      const phoneBase = reopenOnFailure && sameTarget(phoneNoteEditBase, target) ? phoneNoteEditBase : null;
      const baseVersion = edit ? edit.baseVersion : phoneBase ? phoneBase.version : stored?.version;
      // Issue #4398 (a2): the save is an operation of the page. Not sent by its gate (another entry took a
      // 401), nothing happens: no reason, the editor not opened again. The phone's editor (closed at Enter,
      // holding its own text) finds the draft at its next open — left without the event.
      const notSent = (): SessionNoteSaveResult => {
        if (
          reopenOnFailure &&
          sameTarget(targetRef.current, target) &&
          sameTarget(phoneNoteTarget, target)
        ) {
          pendingNoteReopen = { ...target, draft: raw, reason: null, baseVersion };
        }
        return { ok: false, reason: 'not-sent', baseVersion };
      };
      const pressed = operation ?? beginHandoffPageOperation(handoffOwner);
      if (!pressed.mayStart()) return notSent();
      setOverride({
        value: text.length > 0 ? { text, updatedAt: Date.now() } : null,
        base: stored,
      });
      const fail = (reason: SessionNoteSaveFailure, next: number | undefined = baseVersion): SessionNoteSaveResult => {
        // Drop the optimistic value: falling back to the stored note is the
        // honest thing to show. The draft is the caller's, or the phone's below.
        setOverride(null);
        // Handed back to the session it was typed for only (review P2-3), and only
        // while this hook is alive and the phone's receiver is on that session now
        // (2nd review P2-2): its listener does not read the event's target.
        if (
          reopenOnFailure &&
          typeof window !== 'undefined' &&
          sameTarget(targetRef.current, target) &&
          sameTarget(phoneNoteTarget, target)
        ) {
          pendingNoteReopen = { ...target, draft: raw, reason, baseVersion: next };
          window.dispatchEvent(new CustomEvent(SESSION_NOTE_OPEN_EVENT, { detail: target }));
        }
        return { ok: false, reason, baseVersion: next };
      };
      try {
        const response = await fetchForHandoffPage(
          handoffOwner,
          `/api/worktrees/${encodeURIComponent(worktreeId)}/instances/notes`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(
              baseVersion === undefined ? { instanceId, text } : { instanceId, text, baseVersion },
            ),
          },
          handoffPageOperationOptions(pressed),
        );
        if (!response.ok) {
          if (response.status === 409) {
            // A conflict means the list is behind: read it again so what is shown is
            // the truth. The draft's next save names the version the conflict was
            // shown against (2nd review P2-1), not whatever the list holds by then.
            void refresh?.();
            return fail('conflict', await conflictVersion(response, baseVersion));
          }
          return fail(response.status === 400 ? 'rejected' : 'failed');
        }
        await refresh?.();
        return { ok: true };
      } catch (err) {
        if (isHandoffPageOperationRefused(err)) {
          // Not sent (the gate refused it after the press): the optimistic value goes, nothing is told.
          setOverride(null);
          return notSent();
        }
        return fail('failed');
      }
    },
    [handoffOwner, instanceId, refresh, reopenOnFailure, stored, worktreeId],
  );

  return { note: override ? override.value : stored, save };
}

/**
 * The note's one-line editor, shared by the split header and the phone (#2427).
 *
 * One component so the IME guard cannot exist on one surface and not the other.
 * That guard is the point: on a Japanese keyboard the Enter that CONFIRMS a
 * conversion candidate and the Enter that submits are the same key event, and
 * without `isComposing` the first one saves the unconverted kana. Same shape as
 * `TodoPane`'s add-input.
 *
 * Escape cancels. Blur does not commit — the editor is opened from a Radix menu
 * whose close restores focus to its trigger, so a blur-commit would fire on the
 * way in.
 */
export function SessionNoteInput({
  initialText,
  onCommit,
  onCancel,
  ariaLabel,
  placeholder,
  testId,
  value: controlledValue,
  onValueChange,
  error,
}: {
  initialText: string;
  onCommit: (text: string) => void;
  onCancel: () => void;
  ariaLabel: string;
  placeholder: string;
  testId: string;
  /**
   * Issue #3592: the text being typed, held by the caller. The PC split's
   * editor moves between the split's title bar and the action bar when the
   * split count changes, which re-creates this input; a value kept here would
   * be lost with it. Omitted (the phone), the input holds its own.
   */
  value?: string;
  onValueChange?: (value: string) => void;
  /** Issue #4221: why the last save did not land, shown under the input (the PC split). */
  error?: SessionNoteSaveFailure | null;
}) {
  const t = useTranslations('worktree');
  // Issue #4221: the phone's editor, holding its own text, starts from a draft the
  // server refused when it was opened again for that (see `pendingNoteReopen`).
  const [reopened] = useState(() => (controlledValue === undefined ? peekPendingNoteReopen() : null));
  // Review P2-2: the phone's editor fixes the version it was opened on; a reopened
  // one, the version its draft names (2nd review P2-1: the start's after a 400 or a
  // failed request, the conflict's after a 409).
  const [editBase] = useState(() => {
    if (controlledValue !== undefined) return null;
    if (reopened) return { worktreeId: reopened.worktreeId, instanceId: reopened.instanceId, version: reopened.baseVersion };
    return phoneNoteTarget ? { ...phoneNoteTarget } : null;
  });
  useEffect(() => {
    if (reopened) clearPendingNoteReopen(reopened);
  }, [reopened]);
  useEffect(() => {
    if (controlledValue !== undefined) return;
    phoneNoteEditBase = editBase;
    return () => {
      if (phoneNoteEditBase === editBase) phoneNoteEditBase = null;
    };
    // Mount only: the base is the version the editor was opened on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [ownValue, setOwnValue] = useState(reopened?.draft ?? initialText);
  const shownError = error ?? reopened?.reason ?? null;
  const value = controlledValue ?? ownValue;
  const setValue = onValueChange ?? setOwnValue;
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    // Issue #3592: a half-typed draft that moved here is continued, not
    // selected — the next keystroke would replace it.
    if (inputRef.current?.value === initialText) inputRef.current?.select();
    // Mount only: what was there when the editor appeared.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        // Guard against IME composition (Enter confirms the candidate, not the
        // note). Without this an operator converting 「レビュー」 saves 「れびゅー」.
        if (e.nativeEvent.isComposing) return;
        e.preventDefault();
        onCommit(value);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        // The pane's own Escape handling (and the terminal below it) has no
        // business seeing the keystroke that closed this editor.
        e.stopPropagation();
        onCancel();
      }
    },
    [onCancel, onCommit, value],
  );

  return (
    <>
      <input
        ref={inputRef}
        type="text"
        value={value}
        maxLength={SESSION_NOTE_MAX_LENGTH}
        placeholder={placeholder}
        aria-label={ariaLabel}
        data-testid={testId}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={handleKeyDown}
        className="w-full rounded border border-border bg-surface px-2 py-1 text-xs text-surface-foreground placeholder:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
      {shownError && (
        <p role="alert" data-testid={`${testId}-error`} className="mt-1 text-[10px] leading-tight text-danger-foreground">
          {t(sessionNoteFailureKey(shownError))}
        </p>
      )}
    </>
  );
}

export interface TerminalSplitPaneProps {
  worktreeId: string;
  splitIndex: number;
  /** CLI tool backing this split (derived from the instance; used for labels). */
  cliToolId: CLIToolType;
  /** Issue #869: the agent instance id backing this split (tab/split identity). */
  instanceId: string;
  /** Issue #869: the resolved instance for alias display (may be undefined if stale). */
  instance?: AgentInstance;
  /**
   * Issue #869: instances selectable for this split. Already excludes instances
   * used by other splits, and always includes this split's own instance.
   */
  availableInstances: AgentInstance[];
  /** Called when the instance selector picks a different instance. */
  onInstanceChange: (instanceId: string) => void;
  /**
   * Issue #1079: this split's derived agent status, shown as a `StatusDot` in
   * the instance-selector trigger (the session title bar). `BranchStatus` is a
   * subset of `StatusDotStatus`, so callers can pass their derived status
   * directly. Defaults to `idle`.
   */
  status?: StatusDotStatus;
  /**
   * Issue #2775: `status` is a `ready` no rule actually read (the server
   * flagged the frame unclassified). The dot is drawn as the "cannot tell" ring
   * and titled "Unknown" instead. Ignored for every status but `ready`, so a
   * working split can never lose its glow to it. Defaults to false.
   */
  statusUnclassified?: boolean;
  /**
   * Issue #5027: when `status` was last confirmed (epoch ms) while tmux does not
   * answer. The time is then drawn beside the selector, whose tooltip says why.
   * Undefined for a status that was just read.
   */
  statusHeldSince?: number;
  /**
   * Issue #1783: the model this split's agent last reported running, from the
   * structured hook events (`sessionStatusByInstance[instanceId].model`).
   *
   * Rendered as muted small text after the alias — the session title bar is the
   * one surface that is already per-instance, so it is the natural home for a
   * per-instance fact. `null`/`undefined` renders **nothing**: most sessions
   * never report a model (gemini, copilot, any tool without hooks configured),
   * and an "unknown" badge on all of them would be noise on the busiest row of
   * the screen.
   */
  agentModel?: string | null;
  /**
   * Issue #2042: what this split's session has cost and how full its context is,
   * pre-composed — `$0.03 · 8.5K (1%)`, the same three values in the same order
   * opencode's own footer prints.
   *
   * A formatted string rather than the numbers, for the reason `agentModel` is
   * one: this component renders a header row and the wording lives with the
   * other agent labels in `WorktreeDetailSubComponents`, so the pane header and
   * the desktop header's pill tooltip cannot drift apart. `null`/`undefined`
   * renders **nothing** — which is every claude, codex, gemini and copilot pane,
   * none of which publish a cost.
   */
  agentUsage?: string | null;
  /**
   * Issue #2042: the long form for `title` — session title, persona, cost at
   * four decimals, cumulative spend and context occupancy, one per line.
   *
   * Separate from {@link agentUsage} because the chip and its tooltip answer
   * different questions: the chip is what the agent's own footer shows, and this
   * is what distinguishes the session's *cumulative* spend from the context
   * *currently* in use — two numbers that look interchangeable and are not.
   */
  agentUsageDetail?: string | null;
  /** Called when the textarea (or any input) inside this pane gains focus. */
  onFocus: () => void;
  /** Whether tmux attach is in progress for this split. */
  attaching?: boolean;
  /**
   * Rendered directly after the instance selector (Dropdown) and before the
   * search button (Issue #1171). Usually the per-split session End (×) button;
   * empty (`null`) when the split's session is not running.
   */
  headerExtras?: React.ReactNode;
  /**
   * Issue #4117: the session's role, between the chips and `headerExtras`. Handed
   * in because it reads the server, and this component only draws.
   */
  roleStatus?: React.ReactNode;
  /**
   * Issue #2193: which surface this split's body is showing. Presentational
   * only — the pane renders whatever `terminal` contains; this drives the
   * header control's pressed state. Defaults to `'terminal'`.
   */
  surfaceMode?: SurfaceMode;
  /**
   * Issue #2193: called when the header's segmented control picks a surface.
   * OMITTING IT HIDES THE CONTROL, which is what keeps every pre-#2193 caller
   * (and its tests) rendering the header it rendered before.
   */
  onSurfaceModeChange?: (mode: SurfaceMode) => void;
  /** Terminal output area (TerminalDisplay), or the chat surface (Issue #2193). */
  terminal: React.ReactNode;
  /** Navigation buttons + PromptPanel + MessageInput. */
  footer: React.ReactNode;
  /**
   * Issue #2598: the body element (the `flex-1` box `terminal` is drawn in),
   * for the caller that bounds the composer's height by what the body can give
   * up. A callback ref works, so the caller can hold the element in state.
   */
  bodyRef?: React.Ref<HTMLDivElement>;
  /**
   * Issue #2261: whether this split is currently filling the whole terminal row.
   * Presentational — the container owns the state and the layout; this only
   * drives which icon and which label the toggle shows.
   */
  isMaximized?: boolean;
  /**
   * Issue #2261: maximize this split / restore the split layout.
   * OMITTING IT HIDES THE TOGGLE, the same contract `onSurfaceModeChange` uses,
   * which is what keeps every pre-#2261 caller rendering the header it rendered
   * before.
   */
  onToggleMaximize?: () => void;
  /**
   * Issue #3612: a lone split cannot be maximized. Disables (keeps in place,
   * `aria-disabled`) the maximize entries; an already-maximized split can
   * still be restored.
   */
  maximizeDisabled?: boolean;
  /**
   * Issue #3514: draw the accent frame that marks the selected split. The
   * container sets it only for the focused split, and only while more than one
   * split is open. Defaults to false (no frame), the pre-#3514 look.
   */
  showFocusFrame?: boolean;
  /**
   * Issue #3514: end this split's session, offered as an item of the header's
   * "…" menu. Omitted (no running session, or no handler) leaves the item out.
   */
  onEndSession?: () => void;
  /** Optional inline width (flex-grow ratio). When omitted, parent controls layout. */
  style?: React.CSSProperties;
  /**
   * Issue #786 / #869: called when an agent instance is dropped on this split.
   * The container (drop validation owner) decides no-op / reject / apply.
   * Optional — when omitted, drag-drop is inert (backward compat, D-4).
   */
  onDropInstance?: (instanceId: string) => void;
  /**
   * Issue #786 / #869 (D-2): the instanceId currently being dragged, published
   * by the drag source via shared state. Used ONLY to drive the dragOver
   * allowed/forbidden ring, since `dataTransfer.getData()` is unreadable during
   * dragover in real browsers (readable only on drop). `undefined`/`null` when
   * nothing is being dragged.
   */
  draggedInstanceId?: string | null;
}

export const TerminalSplitPane = memo(function TerminalSplitPane({
  worktreeId,
  splitIndex,
  cliToolId,
  instanceId,
  instance,
  availableInstances,
  onInstanceChange,
  status = 'idle',
  statusUnclassified = false,
  statusHeldSince,
  agentModel,
  agentUsage,
  agentUsageDetail,
  onFocus,
  attaching = false,
  headerExtras,
  roleStatus,
  surfaceMode = DEFAULT_SURFACE_MODE,
  onSurfaceModeChange,
  isMaximized = false,
  onToggleMaximize,
  maximizeDisabled = false,
  showFocusFrame = false,
  onEndSession,
  terminal,
  footer,
  bodyRef,
  style,
  onDropInstance,
  draggedInstanceId,
}: TerminalSplitPaneProps) {
  const t = useTranslations('worktree');
  // Issue #2775: the "cannot tell" word for the title-bar dot. `common` because
  // that is where every StatusDot label lives (`common.status.*`).
  const tCommon = useTranslations('common');
  const showUnclassifiedDot = resolveUnclassifiedDot(status, statusUnclassified);
  // Issue #3592: with one split, the action bar's slots to draw the header
  // controls into instead of a title bar of our own (null: the title bar).
  const headerSlots = useSplitHeaderSlots();
  const inActionBar = headerSlots !== null;

  // Issue #2427: this split's session note, read from the list cache and written
  // through the narrow endpoint. See the section above the props for why it does
  // not arrive as a prop like everything else here.
  const { note: sessionNote, save: saveSessionNote } = useSessionNote(worktreeId, instanceId, {
    reopenOnFailure: false,
  });
  // Issue #4398 (a2): the page's registration holder; the note's Enter is a press of the page.
  const handoffOwner = useHandoffPageOwner();
  // Issue #4398 (a2): a draft the page's gate did not send, kept in `noteDraft` for the next open.
  const noteDraftKeptRef = useRef(false);
  const [noteEditing, setNoteEditing] = useState(false);
  // Issue #4221: why the last save did not land; the draft stays in `noteDraft`.
  const [noteError, setNoteError] = useState<SessionNoteSaveFailure | null>(null);
  // Issue #3592: the text being typed in the editor. Held here, in the pane,
  // because the editor itself is re-created whenever it moves between the
  // title bar and the action bar (1 <-> 2+ splits, the bar's "…" panel) —
  // the pane is the one thing that stays put.
  const [noteDraft, setNoteDraft] = useState('');
  const sessionNoteText = sessionNote?.text ?? '';
  // A different session is a different memo; never leave the editor open across
  // an instance swap holding the previous session's text.
  useEffect(() => {
    setNoteEditing(false);
    noteDraftKeptRef.current = false;
  }, [worktreeId, instanceId]);
  // Seeded with the saved note only when a CLOSED editor opens: pressing the
  // edit entry (or the menu item) again while typing keeps what is typed, as
  // the phone's editor does (it stays mounted with its own value).
  const noteEditingRef = useRef(noteEditing);
  noteEditingRef.current = noteEditing;
  // Issue #4221 (review P2-2): the version the draft was seeded from, fixed with it.
  // After a failure, the version the returned draft names (2nd review P2-1).
  const noteBaseRef = useRef<{ baseVersion: number | undefined } | null>(null);
  const sessionNoteVersion = sessionNote?.version;
  const openNoteEditor = useCallback(() => {
    // Issue #4398 (a2): a draft the gate did not send is continued, as a typed one is.
    if (!noteEditingRef.current && !noteDraftKeptRef.current) {
      setNoteDraft(sessionNoteText);
      noteBaseRef.current = { baseVersion: sessionNoteVersion };
    }
    noteDraftKeptRef.current = false;
    noteEditingRef.current = true;
    setNoteEditing(true);
  }, [sessionNoteText, sessionNoteVersion]);
  // Review P2-3: the session this pane is on when a save settles.
  const noteTargetRef = useRef<NoteTarget>({ worktreeId, instanceId });
  noteTargetRef.current = { worktreeId, instanceId };
  const closeNoteEditor = useCallback(() => {
    setNoteError(null);
    setNoteEditing(false);
  }, []);
  // Issue #4221 (2nd review 1): the editor closes at once, as before, and opens again
  // with what was typed and why when the server refuses it (400) or it is stale (409).
  const commitNote = useCallback(
    (text: string) => {
      // Issue #4398 (a2): refused at the press (another entry took a 401), nothing happens — the editor
      // stays open with the draft, no reason is shown, nothing is sent.
      const pressed = beginHandoffPageOperation(handoffOwner);
      if (!pressed.mayStart()) return;
      setNoteError(null);
      setNoteEditing(false);
      noteEditingRef.current = false;
      const target: NoteTarget = { worktreeId, instanceId };
      const edit = noteBaseRef.current ?? undefined;
      noteBaseRef.current = null;
      void saveSessionNote(text, edit, pressed).then((result) => {
        if (result.ok) return;
        // A save for the session this pane was on, not the one it shows now (review P2-3).
        if (!sameTarget(noteTargetRef.current, target)) return;
        if (result.reason === 'not-sent') {
          // Not sent by the gate after the press: not opened again, no reason; the next open continues it.
          noteBaseRef.current = { baseVersion: result.baseVersion };
          setNoteDraft(text);
          noteDraftKeptRef.current = true;
          return;
        }
        noteBaseRef.current = { baseVersion: result.baseVersion };
        setNoteDraft(text);
        setNoteError(result.reason);
        noteEditingRef.current = true;
        setNoteEditing(true);
      });
    },
    [handoffOwner, instanceId, saveSessionNote, worktreeId],
  );
  // Opened from the session-title menu on the NEXT macrotask: Radix restores
  // focus to the menu trigger as it closes, so an editor mounted synchronously
  // in `onSelect` would be focused and then immediately un-focused.
  const openNoteEditorFromMenu = useCallback(() => {
    setTimeout(openNoteEditor, 0);
  }, [openNoteEditor]);

  // Issue #3592: in the action bar the editor is `fixed` under the session
  // controls rather than `absolute` off them. The bar's left group is what its
  // width fit measures, and a 288px absolute editor hanging out of it counts as
  // its overflow ("does not fit") — the fit would fold the controls, and the
  // editor with them, the moment it opened. A fixed box is not part of any
  // ancestor's overflow; it stays in the slot's DOM, and so in the split's.
  // Placed before paint whenever the controls change place (the slots: inline,
  // parked hidden, the "…" panel), then followed once per frame while open —
  // the anchor moves without anything resizing (the bar's fit, a label left of
  // it), as the Verification reason popover follows its chip. While the anchor
  // is hidden (parked) there is no position: none is carried into the next
  // place it is shown.
  const barSessionRef = useRef<HTMLDivElement | null>(null);
  // Issue #3631: the agent's name in the selector trigger.
  const sessionLabelRef = useRef<HTMLSpanElement | null>(null);
  // Issue #4873 r4: the title bar and its fit row, measured in the browser.
  const headerFitRef = useRef<HTMLDivElement | null>(null);
  const headerRowRef = useRef<HTMLDivElement | null>(null);
  const barNotePosition = useBarNotePosition(
    noteEditing,
    inActionBar,
    headerSlots,
    barSessionRef,
    BAR_NOTE_EDITOR_WIDTH,
    BAR_NOTE_EDITOR_MARGIN,
  );

  const {
    handleDragOver,
    handleDragEnter,
    handleDragLeave,
    handleDrop,
    dragRingClass,
    focusRingClass,
  } = useSplitDragDrop(onDropInstance, draggedInstanceId, availableInstances, AGENT_INSTANCE_DND_MIME);

  // Issue #3514: the selected split is framed in accent, so which pane the
  // header "+" / the Action bar's maximize will act on is visible at a glance.
  const borderClass = showFocusFrame ? 'border-accent-500' : 'border-border';
  // Issue #3592: with its controls in the action bar, the lone split sits
  // flush under the bar, whose bottom border is its top edge — the band above
  // the terminal is the header and the bar, and not a pixel more.
  const flushTopClass = inActionBar ? ' border-t-0 rounded-t-none' : '';

  const handleSearchClick = useCallback(() => {
    // Issue #47 / #4910: address this split; only its TerminalDisplay answers.
    dispatchTerminalSearchOpen(splitIndex);
  }, [splitIndex]);

  // Bubble-up focus from anywhere inside (textarea, terminal click).
  // We use onFocusCapture so we don't depend on individual children calling onFocus.
  const handleFocusCapture = useCallback(() => {
    onFocus();
  }, [onFocus]);

  const splitLabel = `Terminal split ${splitIndex + 1}`;
  // Alias-first label for the selector trigger + attach skeleton (falls back to
  // the CLI tool name when the instance is stale/undefined).
  const attachLabel = getInstanceLabel(instance ?? { cliTool: cliToolId });
  const selectInstanceLabel = t('terminal.selectInstance', { split: splitLabel });
  // [Issue #2307] i18n-ized (was a hardcoded English string) so it can drive
  // both the Tooltip and the aria-label without drifting apart.
  const searchLabel = t('terminal.searchOutput', { split: splitLabel });
  // Issue #2427: the note's own strings. `noteStamp` is the compact absolute
  // time (`14:32` today, `9/7 14:32` before today) and it is composed into the
  // tooltip rather than printed twice — the header row shows the memo and the
  // stamp side by side, and the tooltip is where the untruncated pair lives.
  const noteEditLabel = t('sessionNote.editLabel', { split: splitLabel });
  const noteStamp = sessionNote ? formatSessionNoteTimestamp(new Date(sessionNote.updatedAt)) : '';
  const noteLabel = sessionNote
    ? t('sessionNote.label', { note: sessionNote.text, time: noteStamp })
    : '';
  // Issue #3592: in the action bar the model and the cost are drawn only as
  // far as the bar's width allows, so the selector carries them as its tooltip
  // — the same strings the two chips' own tooltips use.
  const sessionTitle = resolveSelectorTitle(t, inActionBar, agentModel, agentUsage, agentUsageDetail);
  // Issue #5027: the tooltip carries the time as well as the reason, because a
  // narrow title bar has no room to draw the time.
  const heldTime =
    statusHeldSince === undefined
      ? null
      : tCommon('heldStatus.short', { time: formatConfirmedTime(statusHeldSince) });
  const selectorTitle = heldTime
    ? [sessionTitle, `${heldTime} · ${tCommon('heldStatus.long')}`].filter(Boolean).join('\n')
    : sessionTitle;
  // Issue #5027: the action bar always draws the time, and has no title bar to
  // measure. In a title bar the width is measured here, not by a container
  // query: the fit below does not hide anything when the bar only gets wider,
  // and does not see a class change, so it has to be told through `contentKey`.
  const heldTimeFits = useDrawsHeldTime(
    headerFitRef,
    heldTime !== null && !inActionBar,
    SPLIT_HEADER_HELD_TIME_MIN_PX,
  );
  const drawsHeldTime = heldTime !== null && (inActionBar || heldTimeFits);

  // Issue #4873 r4/r6: fit the title bar's operations to the row's real width
  // (alias, stale mark, note, usage, translation and font included). Until the
  // first measurement every arbitrary operation is hidden; then they are
  // hidden in priority order (role restart → note → End × → search → maximize).
  // The same hook measures every readable floor (#3631's name floor included)
  // through the single shared function (INV-F').
  const { hiddenOperations } = useSplitHeaderFit({
    headerRef: headerFitRef,
    rowRef: headerRowRef,
    enabled: !inActionBar,
    readableFloorPx: BAR_SESSION_LABEL_MIN_WIDTH,
    nameRef: sessionLabelRef,
    contentKey: [
      attachLabel,
      agentModel ?? '',
      agentUsage ?? '',
      agentUsageDetail ?? '',
      sessionNoteText,
      sessionNote?.updatedAt ?? '',
      noteStamp,
      status,
      drawsHeldTime ? heldTime : '',
    ].join('\n'),
  });

  // Issue #3592: the controls of this split's title bar. Drawn in the title
  // bar with two or more splits, and — the same elements — portalled into the
  // action bar's slots with one split (see `SplitPaneHeaderControls`).
  const sessionControls = (
    <>
      {/* Issue #1079: native <select> → Radix DropdownMenu. The trigger reads as
          a session title (StatusDot + alias + chevron); the radio group keeps
          the same single-select value/onChange semantics as the old <select>. */}
      <DropdownMenu>
        <DropdownMenuTrigger
          data-testid={`cli-selector-${splitIndex}`}
          aria-label={selectInstanceLabel}
          title={selectorTitle}
          // Issue #3631: in the title bar the trigger keeps its automatic
          // minimum (dot + the name's floor + chevron) instead of `min-w-0`.
          className={`flex items-center ${
            inActionBar
              ? 'min-w-0 gap-1.5 px-1.5'
              : 'gap-0.5 px-0.5 @min-[310px]:gap-1.5 @min-[310px]:px-1.5'
          } max-w-[12rem] rounded py-0.5 text-xs border border-border bg-surface text-surface-foreground hover:bg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:ring-2 data-[state=open]:ring-ring transition-colors`}
        >
          <StatusDot
            status={status}
            size="sm"
            aria-hidden
            data-testid={`split-status-indicator-${splitIndex}`}
            label={showUnclassifiedDot ? tCommon(UNCLASSIFIED_STATUS_LABEL_KEY) : undefined}
            className={showUnclassifiedDot ? UNCLASSIFIED_STATUS_DOT_CLASS : undefined}
            data-unclassified={showUnclassifiedDot ? 'true' : undefined}
          />
          <span
            ref={sessionLabelRef}
            className="truncate"
            // Issue #4873 r4: in the title bar the span stays one line and
            // ellipsized while its min-content can shrink to the #3631 floor.
            style={inActionBar ? undefined : SELECTOR_LABEL_FIT_STYLE}
            // Issue #3615: in the action bar, a name clipped narrower than this
            // folds the controls behind "…" instead.
            {...(inActionBar ? { [FIT_MIN_WIDTH_ATTR]: BAR_SESSION_LABEL_MIN_WIDTH } : {})}
          >
            {attachLabel}
          </span>
          <ChevronDown size={14} aria-hidden="true" className="flex-shrink-0 opacity-70" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="min-w-[10rem]"
          // Issue #3592: in the action bar's "…" panel this menu is a layer of
          // the panel — a press in it must not close the panel under it.
          data-floating-layer={inActionBar ? 'true' : undefined}
        >
          <DropdownMenuRadioGroup value={instanceId} onValueChange={onInstanceChange}>
            {availableInstances.map(inst => (
              <DropdownMenuRadioItem key={inst.id} value={inst.id}>
                {getInstanceLabel(inst)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          {/* Issue #2427: the note's entry point on PC, inside the menu that
              already exists rather than as a new header control. The Issue
              requires that an EMPTY note put nothing extra in the header, and
              a header row that already carries four controls has no room for
              a fifth that is blank most of the time. When the note is set it
              is also clickable in the row itself. */}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            data-testid={`split-session-note-menu-item-${splitIndex}`}
            onSelect={openNoteEditorFromMenu}
          >
            <StickyNote size={14} aria-hidden="true" className="opacity-70" />
            {t('sessionNote.menuItem')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Issue #5027: this status is the last confirmed one. It never wraps or
          shrinks: the optional operations and the "…" fold give way to it. In
          a title bar under 480px it would push the role mark onto the "…" once
          the model's name is drawn too (measured clear from 470px; from 410px
          without the model), so there it is left to the selector's tooltip.
          Hidden from screen readers, which get it from that tooltip at every
          width. */}
      {heldTime && (
        <span
          aria-hidden="true"
          className={
            drawsHeldTime
              ? 'flex-shrink-0 whitespace-nowrap text-[10px] leading-none tabular-nums text-muted-foreground'
              : 'hidden'
          }
        >
          {heldTime}
        </span>
      )}

      <SplitSessionChips
        splitIndex={splitIndex}
        splitLabel={splitLabel}
        inActionBar={inActionBar}
        surfaceMode={surfaceMode}
        onSurfaceModeChange={onSurfaceModeChange}
        agentModel={agentModel}
        agentUsage={agentUsage}
        agentUsageDetail={agentUsageDetail}
        sessionNote={sessionNote}
        noteStamp={noteStamp}
        noteLabel={noteLabel}
        noteEditLabel={noteEditLabel}
        openNoteEditor={openNoteEditor}
      />

      {/* Issue #4117: absent when no role is involved. */}
      {roleStatus}

      {/* Issue #1171: session-scoped extras (the End × button) sit directly
          after the instance selector, before the search button, so the
          terminate action reads as tied to the selected session. The search
          button keeps `ml-auto` and stays pinned to the right edge.
          Issue #4873 r4: the display:contents wrapper is a flex-invisible box
          around the Tooltip wrapper, hidden as a whole when End × gives way. */}
      {headerExtras ? (
        <span
          data-4873-op="end"
          className={hiddenOperations.has('end') ? 'hidden' : 'contents'}
        >
          {headerExtras}
        </span>
      ) : null}
    </>
  );

  const actionControls = (
    <SplitActionControls
      splitIndex={splitIndex}
      splitLabel={splitLabel}
      searchLabel={searchLabel}
      inActionBar={inActionBar}
      isMaximized={isMaximized}
      maximizeDisabled={maximizeDisabled}
      onSearchClick={handleSearchClick}
      onToggleMaximize={onToggleMaximize}
      onEndSession={onEndSession}
      hideSearch={hiddenOperations.has('search')}
      hideMaximize={hiddenOperations.has('maximize')}
    />
  );

  // Issue #2427: the note editor, absolutely positioned UNDER the header
  // so opening it never changes the header's height — this row sits above
  // a terminal whose visible height is a measured budget (#2106), and a
  // popover that pushed it down would resize the pane every time somebody
  // wrote a memo. `z-30` clears the terminal's own painted rows.
  const noteEditor = noteEditing ? (
    <div
      data-testid={`split-session-note-editor-${splitIndex}`}
      // Issue #3592: in the action bar it is fixed (see `barNotePosition`)
      // with a width of its own.
      style={
        inActionBar
          ? barNotePosition
            ? { top: barNotePosition.top, left: barNotePosition.left, width: BAR_NOTE_EDITOR_WIDTH }
            : // Placed before paint (the layout effect); never `visibility:
              // hidden` meanwhile, which would refuse the input's focus.
              { top: 0, left: 0, width: BAR_NOTE_EDITOR_WIDTH }
          : undefined
      }
      className={`rounded-md border border-border bg-surface p-2 shadow-lg ${
        inActionBar ? 'fixed z-50' : 'absolute top-full z-30 mt-1 inset-x-2'
      }`}
    >
      <SessionNoteInput
        initialText={sessionNoteText}
        value={noteDraft}
        onValueChange={setNoteDraft}
        error={noteError}
        onCommit={commitNote}
        onCancel={closeNoteEditor}
        ariaLabel={noteEditLabel}
        placeholder={t('sessionNote.placeholder')}
        testId={`split-session-note-input-${splitIndex}`}
      />
      <p className="mt-1 text-[10px] leading-tight text-muted-foreground">
        {t('sessionNote.hint')}
      </p>
    </div>
  ) : null;

  return (
    <div
      role="region"
      aria-label={splitLabel}
      data-testid={`terminal-split-pane-${splitIndex}`}
      data-split-index={splitIndex}
      data-focused={showFocusFrame ? 'true' : undefined}
      style={style}
      // Issue #1079: the pane is a card (rounded, clipped, hairline border).
      // Focus is expressed subtly via `focus-within` (a soft accent ring) instead
      // of the old flashy full-perimeter accent border.
      className={`flex flex-col min-w-0 h-full rounded-lg overflow-hidden border ${borderClass} bg-surface${flushTopClass}${focusRingClass}${dragRingClass}`}
      onFocusCapture={handleFocusCapture}
      onMouseDown={onFocus}
      // Issue #786: drop target handlers. Separate event system from
      // onMouseDown(onFocus)/onFocusCapture, so they do not compete (S3-007).
      // No-ops when dropEnabled is false (drop props omitted).
      onDragOver={handleDragOver}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Header: session title bar — instance selector (status + alias) + search.
          `relative` anchors the Issue #2427 note editor, which is absolutely
          positioned below this row so that opening it cannot change the header's
          height (and therefore cannot resize the terminal underneath).
          Issue #3592: a fixed 30px, and absent while this is the only split —
          its controls are then in the action bar (the portals below).
          Issue #4485: in a narrow pane the controls' minimum width exceeds the
          row. `overflow-x-clip` stops Chromium scrolling the pane's outer
          `overflow-hidden` to reveal a focused control that spills out (which
          shifted the composer too) without making this row a scroll container;
          y stays `visible`, so the note editor below the 30px row is not cut.
          Issue #4873 r4: the row's fit is measured from its real width by
          `useSplitHeaderFit`: fixed container thresholds are gone, so an alias,
          a stale role mark, a translation or a font change is part of the
          same decision. Until the first measurement every arbitrary operation
          (role restart, note, End ×, search, maximize) is display:none; then
          they are restored/hidden in priority order (role restart → note →
          End × → search → maximize) until the row fits. Hidden controls free
          their width for the model/usage/role chips and leave no invisible
          gap in the row (their actions stay in the selector menu / "…"). The
          "…" trigger is always absolute at the right edge at every width (the
          row reserves its width in the right padding), so "…" is visible and
          Tab-reachable regardless of content width. `@container` still drives
          the chrome's compact spacing: below 310px the row uses 2px left /
          18px right padding and the "…" sits 2px from the right edge, so a
          focused control's 2px ring stays inside the header's clip; the
          selector's own padding/gap tightens in the same compact band so its
          #3631 name floor and the surface toggle fit at ~270px. At ~210px the
          surface toggle itself still spills — deferred to Issue #4884 — and
          the toggle stays visible per #2193. The note chip clips its own
          content (`overflow-hidden`) when squeezed so its fixed timestamp
          cannot paint over the tabbables to its right. */}
      {headerSlots ? null : (
        <div
          ref={headerFitRef}
          data-testid={`split-header-${splitIndex}`}
          className="relative h-[30px] bg-surface-2 border-b border-border flex-shrink-0 overflow-x-clip @container"
        >
          <div className="h-full w-full pl-[2px] pr-[18px] @min-[310px]:pl-2 @min-[310px]:pr-[38px]">
            <div
              ref={headerRowRef}
              className={`flex h-full w-full min-w-0 items-center gap-0 @min-[310px]:gap-2 [&_[data-testid^=split-session-note-]]:overflow-hidden ${
                hiddenOperations.has('roleRestart') ? HEADER_HIDDEN_ROLE_RESTART_CLASS : ''
              } ${hiddenOperations.has('note') ? HEADER_HIDDEN_NOTE_CLASS : ''}`}
            >
              {sessionControls}
              {actionControls}
            </div>
          </div>
          {noteEditor}
        </div>
      )}
      {/* Issue #3592: the lone split's controls in the action bar. The pane stays
          put in the React tree, so only these move when the split count does. */}
      {headerSlots
        ? createPortal(
            // `data-split-index`: these controls are this split's even out
            // of its subtree, for the split's own shortcuts (Mod+Shift+M /
            // Mod+Shift+Enter resolve their owner through it).
            <div
              ref={barSessionRef}
              data-testid={`split-bar-session-${splitIndex}`}
              data-split-index={splitIndex}
              // Issue #3651: one line on the bar; folded into the narrow "…"
              // panel (the slot's `data-folded`), the controls wrap onto
              // further lines (`gap-1.5` spaces the lines too).
              className={BAR_SESSION_ROW_CLASS}
            >
              {sessionControls}
              {noteEditor}
            </div>,
            headerSlots.session,
          )
        : null}
      {headerSlots
        ? createPortal(
            <div
              data-testid={`split-bar-actions-${splitIndex}`}
              data-split-index={splitIndex}
              className="flex items-center gap-0.5"
            >
              {actionControls}
            </div>,
            headerSlots.actions,
          )
        : null}

      {/* Body: terminal display (or attach skeleton) */}
      <div ref={bodyRef} className="flex-1 min-h-0 relative" data-testid={`split-body-${splitIndex}`}>
        {attaching ? (
          <div
            data-testid={`terminal-attach-skeleton-${splitIndex}`}
            className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground bg-surface-2/80"
            role="status"
            aria-live="polite"
          >
            Attaching {attachLabel} session...
          </div>
        ) : null}
        {terminal}
      </div>

      {/* Footer: navigation + prompt + message input */}
      <div className="flex-shrink-0 border-t border-border p-2 bg-surface-2">
        {footer}
      </div>
    </div>
  );
});

export default TerminalSplitPane;
