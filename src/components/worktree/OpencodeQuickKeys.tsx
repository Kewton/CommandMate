'use client';

/**
 * OpencodeQuickKeys — the opencode chords CommandMate's read-only terminal
 * cannot otherwise reach (Issue #2046).
 *
 * The terminal pane is read-only, so the ONLY way a key reaches opencode is a
 * button that POSTs to `/api/worktrees/[id]/special-keys`. opencode 1.18.22
 * prints two of its own bindings in its footer (`tab agents`, `ctrl+p
 * commands`) and hides the rest behind a `ctrl+x` leader; none of them were
 * reachable before this component existed.
 *
 * ## What is on the strip, and what is deliberately not
 *
 * Every key here was read out of opencode 1.18.22's own default keybind table
 * and then driven against a live TUI on an isolated `HOME` and a private tmux
 * socket. The run is `docs/design/opencode-server-live-verification.md` §22.
 *
 * Three of opencode's real bindings are **not** here:
 *
 *   - **`ctrl+x b` (`sidebar_toggle`).** Measured, and refused. #2047 established
 *     that opencode paints its sidebar at ≥121 columns and that the sidebar
 *     shares capture ROWS with the transcript, which breaks three readers. What
 *     #2046 measured is that the explicit toggle **overrides that width gate**:
 *     at the 80 columns `resolveOpencodePaneWidth()` defaults to, `ctrl+x b`
 *     turns the sidebar on anyway, and the same frame then reads `running` /
 *     `unknown_frame` instead of `ready` / `opencode_response_complete`, with
 *     the sidebar's own text saved as the assistant's reply. Escape does not
 *     undo it. Before the first turn the binding is inert instead, and the `b`
 *     lands in the composer as literal text. There is no width at which the
 *     button is both useful and safe, so it is not offered.
 *   - **`f2` (`model_cycle_recent`).** Switches the active model with no dialog
 *     and no confirmation. It could not be measured without first putting a
 *     second model in the recent list, which means opening the model picker —
 *     the one thing §4 of the design doc forbids, because the picker rewrites
 *     opencode's default model. Unmeasured, so not published.
 *   - **`ctrl+x q` (`app_exit`).** Killing the agent already has its own
 *     affordance; a one-click quit next to nine navigation keys is a misfire
 *     waiting to happen.
 *
 * ## Why some buttons disable themselves
 *
 * `sidebar_toggle`, `messages_undo`, `messages_redo`, `session_compact` and
 * `session_timeline` are SESSION-SCOPED in opencode: on the home screen — the
 * pane's state until its first turn completes — the leader does not consume the
 * following letter, and that letter is typed into the composer instead
 * (measured for `b` / `u` / `r` / `c` / `g`). A stray character there is visible
 * in {@link UnsentComposerBar}, but it also flips detection from `ready` /
 * `input_prompt` to `running` / `unknown_frame` until it is cleared. So the
 * session-scoped group is disabled until this pane reports an agent session.
 * `agentSession.session` is the signal, which means a pane whose event stream is
 * not wired keeps them disabled — a visible, reversible degradation, chosen over
 * a button that quietly types junk.
 *
 * ## The chord itself
 *
 * A leader chord is ONE request carrying TWO array entries, `['C-x', 'b']`.
 * `sendSpecialKeys()` sends them one at a time with `SPECIAL_KEY_DELAY_MS`
 * (100 ms) between, and opencode's `leader_timeout` default is 2000 ms; the
 * 100 ms gap was confirmed to land the chord 3/3 on a live TUI. The leader key
 * itself is read from `OPENCODE_LEADER_KEY` rather than written next to each
 * row, so a tool whose leader differs changes one declaration.
 *
 * ## OpenCode V2 gets its own table (Issue #2966)
 *
 * `opencode2` 2.0.18 keeps the `ctrl+x` leader but not v1's layout: the agent
 * switch is `shift+tab` (and `tab` is not one), `ctrl+x t` is no longer themes,
 * and the session-scoped chords cannot be gated because nothing reports a v2
 * session. So the table is chosen by tool id ({@link GROUPS_BY_TOOL}) and v1's
 * seventeen keys are untouched. The measurement is on {@link V2_DIRECT_KEYS},
 * {@link V2_GLOBAL_CHORDS} and {@link V2_GROUPS}.
 *
 * ## Both screens fold it away (Issue #2106 for the phone, #2131 for PC)
 *
 * Seventeen 44px targets do not fit beside a terminal on a phone. Measured in a
 * real browser at the two viewports #2106 names — see
 * `tests/e2e/mobile-opencode-quick-keys-2106.spec.ts` — this strip wraps to
 * SEVEN rows and stands **378px** tall at both 390x730 and 360x640, which left
 * `TerminalDisplay` 40px at 390x730 and **0px** at 360x640. (#2106's own
 * estimate, taken from label widths rather than a browser, said ~265px for the
 * strip and ~140px left for the terminal. The measurement is worse on both
 * counts and is what this component now records.)
 *
 * #2106 then wrote here that PC did not need the same treatment "because a split
 * pane has the width and nothing there is being squeezed". **That was wrong, and
 * it was wrong because nobody had measured PC.** #2131 did:
 *
 *   | PC configuration      | quick keys        | TerminalDisplay |
 *   |-----------------------|-------------------|-----------------|
 *   | claude, 1 split       | none              | 670px           |
 *   | opencode, 1 split     | 206px             | 456px  (-32%)   |
 *   | opencode, 3 splits    | 578px / 11 rows   | **64px** (-90%) |
 *
 * The 3-split row carries its own control: splits 1 and 2 showed no strip and
 * kept 650px of terminal in the SAME frame, so the only variable is the strip.
 * A split pane does not have the width — it has a THIRD of it — and the terminal
 * pays the entire bill, because the footer block is `flex-shrink-0` while
 * `TerminalDisplay` is the sole `flex-1 min-h-0` sibling.
 *
 * So both callers pass `collapsible` now. What they do NOT share is the
 * preference behind it: `layout` selects a per-screen localStorage key and a
 * per-screen default (phone CLOSED, PC OPEN) — see
 * {@link useOpencodeQuickKeysDisclosure}. PC's own measurements live in
 * `tests/e2e/desktop-opencode-quick-keys-2131.spec.ts`, which is the regression
 * guard #2106 did not have.
 *
 * ## Why the key notation disappears on a narrow pane (Issue #2131)
 *
 * The phone passes `compact`, which drops the `ctrl+x g` suffix beside each
 * label; PC did not, so the same seventeen buttons are wider on PC than on a
 * phone and wrap into MORE rows at the same width (378px / 7 rows on a phone
 * against 578px / 11 rows in a 3-split PC pane). PC now drops the suffix too —
 * but only while the strip is actually narrow, via a CSS container query
 * ({@link OPENCODE_QUICK_KEYS_NOTATION_MIN_CONTAINER_PX}) rather than a measured
 * breakpoint in JS. It is worth 150px in a 3-split pane (open strip 494px →
 * 344px), all of which the terminal gets.
 *
 * A container query, not `ResizeObserver`: #2131 explicitly refused deciding
 * anything from an observed width, the pane width is not knowable from the props
 * this component is given (`TerminalSplitContainer` owns the split count and
 * `PaneResizer` owns the widths, neither of which reaches here), and the browser
 * already re-evaluates the query on every resize with no render of ours. The
 * suffix stays in `title` and `aria-label` at every width, so nothing is lost
 * from the accessible name — only the printed glyphs go.
 *
 * ## The press-feedback timer is owned, not fired and forgotten (Issue #2174)
 *
 * The highlight that follows a press is a `setTimeout` that clears `activeId`
 * after {@link KEY_PRESS_FEEDBACK_RESET_MS}. It arrived with the strip itself in
 * #2046 (`ceb1059d`) — not in #2131, which #2174's text names because
 * `git log -1 -- <this file>` reports the file's LAST commit rather than the
 * line's — and it arrived without a handle, so nothing could cancel it: a pane
 * unmounted inside those 150 ms left a callback that still ran and still called
 * `setActiveId(null)`. In a browser that is inert — React drops the update on a
 * torn-down root. Under jsdom it is not: when the timer outlives the test that
 * armed it, it fires against an environment whose `window` is already gone, and
 * surfaces as an unhandled error attributed to whichever test happens to be
 * running at the time.
 *
 * So the id lives in a ref and is cleared in both places that can invalidate it
 * — the next press (which re-arms from zero rather than inheriting the previous
 * press's remaining time) and unmount. That is the shape every other transient
 * feedback timer in this tree already uses ({@link CopyButton},
 * `TruncationTooltip`, `MemoCard`). Nothing observable moves: the highlight
 * still appears synchronously on press and still clears exactly
 * `KEY_PRESS_FEEDBACK_RESET_MS` later.
 *
 * Issue #2176 found the identical uncollected timer still open in
 * `TerminalEscapeHatch` and `NavigationButtons` — which share this component's
 * `useSpecialKeys` transport but not its file, so #2174's fix never reached them
 * — and moved the whole thing into {@link useKeyPressFeedback} rather than
 * copying it twice more. This file now consumes that hook; the ref, both
 * `clearTimeout` sites and the observable timing above are unchanged, they just
 * live one level down. The one thing that stayed here is `send()`: the hook owns
 * the highlight and nothing else.
 */

import { memo, useCallback, useId } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown } from 'lucide-react';
import type { CLIToolType } from '@/lib/cli-tools/types';
import { OPENCODE_LEADER_KEY } from '@/types/terminal-keys';
import { useSpecialKeys } from '@/hooks/useSpecialKeys';
import { useKeyPressFeedback } from '@/hooks/useKeyPressFeedback';
import { stripAnsi } from '@/lib/detection/ansi';
import { normalizeTuiFrameForDetection } from '@/lib/detection/tui-detection-frame';
import { findOpencodeV2DialogTitle } from '@/lib/detection/tools/opencode-v2/dialog-title';
import { OPENCODE_V2_LIVE_REGION } from '@/lib/detection/tools/opencode-v2/live-region';
import {
  useOpencodeQuickKeysDisclosure,
  type OpencodeQuickKeysLayout,
} from '@/hooks/useOpencodeQuickKeysDisclosure';

export interface OpencodeQuickKeysProps {
  worktreeId: string;
  /**
   * Rendered for `'opencode'` and (Issue #2966) `'opencode-v2'`, each with its
   * own key table; anything else renders nothing at all.
   */
  cliToolId: CLIToolType;
  /** Agent instance id. Defaults to the primary instance (`=== cliToolId`). */
  instanceId?: string;
  /**
   * Whether opencode has reported a session for this pane.
   *
   * Gates the session-scoped chords — see the module docblock. Callers pass
   * `agentSession.session !== null`.
   */
  hasAgentSession: boolean;
  /** Trigger an immediate terminal refresh after the keys are sent. */
  onKeysSent?: () => void;
  /** Phone rendering: drop the key-notation suffix, keep the touch targets. */
  compact?: boolean;
  /**
   * Issue #2106: wrap the strip in a persisted disclosure.
   *
   * When on, the component renders a single 44px toggle row and reveals the
   * toolbar underneath only while open; the open/closed state is device-wide and
   * survives reloads ({@link useOpencodeQuickKeysDisclosure}).
   *
   * Both real callers pass it since Issue #2131 (the phone since #2106). It
   * still defaults to OFF, which is what an embedder that has already solved its
   * own vertical budget gets, and what the always-open toolbar tests assert.
   */
  collapsible?: boolean;
  /**
   * Issue #2131: which screen's disclosure preference to read, and how wide the
   * strip must be before it prints the key notation.
   *
   * Only meaningful together with `collapsible`. Defaults to `'mobile'` — the
   * only caller that existed before #2131 — so nothing about the phone changes.
   */
  layout?: OpencodeQuickKeysLayout;
}

/** One button: a label, the keys it sends, and whether it needs a session. */
interface QuickKeyDef {
  /** Stable id, also the translation key under `worktree.opencodeQuickKeys`. */
  id: string;
  /** Key names sent in one special-keys request, in order. */
  keys: readonly string[];
  /** Key notation shown beside the label and spoken in the accessible name. */
  notation: string;
  /** True when opencode only honours this binding once a session exists. */
  sessionScoped?: boolean;
}

/** Build a leader chord from the tool's declared leader key. */
function chord(letter: string): readonly string[] {
  return [OPENCODE_LEADER_KEY, letter];
}

/* eslint-disable no-restricted-syntax -- i18n(#1271): the `notation` strings are
   opencode's own key notation (`tab`, `ctrl+p`, `ctrl+x a`), printed that way in
   its footer and its command palette. They are identical in every locale. Every
   prose label is a translation key resolved through t() at render time. */

/** Keys opencode honours with no leader and in every state. */
const DIRECT_KEYS: ReadonlyArray<QuickKeyDef> = [
  { id: 'agentNext', keys: ['Tab'], notation: 'tab' },
  { id: 'agentPrev', keys: ['BTab'], notation: 'shift+tab' },
  { id: 'commands', keys: ['C-p'], notation: 'ctrl+p' },
  { id: 'variant', keys: ['C-t'], notation: 'ctrl+t' },
];

/** Leader chords that open a dialog whether or not a session exists. */
const GLOBAL_CHORDS: ReadonlyArray<QuickKeyDef> = [
  { id: 'agents', keys: chord('a'), notation: 'ctrl+x a' },
  { id: 'sessions', keys: chord('l'), notation: 'ctrl+x l' },
  { id: 'newSession', keys: chord('n'), notation: 'ctrl+x n' },
  { id: 'models', keys: chord('m'), notation: 'ctrl+x m' },
  { id: 'themes', keys: chord('t'), notation: 'ctrl+x t' },
];

/** Leader chords opencode ignores until the pane has a session. */
const SESSION_CHORDS: ReadonlyArray<QuickKeyDef> = [
  { id: 'timeline', keys: chord('g'), notation: 'ctrl+x g', sessionScoped: true },
  { id: 'undo', keys: chord('u'), notation: 'ctrl+x u', sessionScoped: true },
  { id: 'redo', keys: chord('r'), notation: 'ctrl+x r', sessionScoped: true },
  { id: 'compact', keys: chord('c'), notation: 'ctrl+x c', sessionScoped: true },
];

/**
 * Transcript scrolling. Already in every tool's base vocabulary since #1017, so
 * nothing about the transport changes here — opencode simply binds them too
 * (`messages_page_up: pageup`, `messages_first: ctrl+g,home`,
 * `messages_last: ctrl+alt+g,end`).
 */
const SCROLL_KEYS: ReadonlyArray<QuickKeyDef> = [
  { id: 'pageUp', keys: ['PageUp'], notation: 'pgup' },
  { id: 'pageDown', keys: ['PageDown'], notation: 'pgdn' },
  { id: 'first', keys: ['Home'], notation: 'home' },
  { id: 'last', keys: ['End'], notation: 'end' },
];

/* eslint-enable no-restricted-syntax */

const GROUPS: ReadonlyArray<ReadonlyArray<QuickKeyDef>> = [
  DIRECT_KEYS,
  GLOBAL_CHORDS,
  SESSION_CHORDS,
  SCROLL_KEYS,
];

/* eslint-disable no-restricted-syntax -- i18n(#1271): opencode's own key
   notation, identical in every locale; see the block above DIRECT_KEYS. */

/**
 * OpenCode V2's leaderless keys (Issue #2966).
 *
 * Measured on `opencode2` 2.0.18 (private tmux socket, 80 columns, isolated
 * `HOME` / XDG dirs). The footer reads `shift+tab agents  ctrl+p commands`, and
 * `shift+tab` is the ONLY agent switch: it toggles `Build` ⇄ `Plan` on the home
 * screen and inside a session alike. `tab` does not switch agents at all — on
 * an empty or a typed composer it changes nothing, and in the `/` completion
 * list it completes the highlighted entry (it opened `Select agent` there). So
 * v1's `agentNext` = `Tab` is not carried over, and there is no `agentPrev`
 * (two agents, one key, no reverse binding to offer).
 *
 * Nor is `shift+tab` on this strip any more (Issue #3038). It was `agentNext`
 * here until the agent toggle moved to the mode button beside the composer
 * (`AgentModeControl`, declared in `lib/cli-tools/agent-mode-spec.ts`), which
 * also shows the current agent and works from the chat surface. One key, one
 * button: the strip sends neither `BTab` nor `Tab`.
 *
 * `ctrl+p` opens the command palette in every state. `ctrl+t` is the palette's
 * `Variant cycle ctrl+t`; with a model that has no variants it changes nothing.
 */
const V2_DIRECT_KEYS: ReadonlyArray<QuickKeyDef> = [
  { id: 'commands', keys: ['C-p'], notation: 'ctrl+p' },
  { id: 'variant', keys: ['C-t'], notation: 'ctrl+t' },
];

/**
 * OpenCode V2's leader chords that open a dialog on the home screen and in a
 * session alike (Issue #2966): `ctrl+x a` Select agent, `ctrl+x l` Sessions,
 * `ctrl+x n` New session, `ctrl+x m` Select model — each also printed beside
 * its entry in 2.0.18's palette.
 *
 * `themes` (`ctrl+x t`) is NOT here: 2.0.18 has no key for `Switch theme`. On
 * the home screen the leader lets the `t` through into the composer, and inside
 * a session `ctrl+x t` is `Show terminal pane`.
 */
const V2_GLOBAL_CHORDS: ReadonlyArray<QuickKeyDef> = [
  { id: 'agents', keys: chord('a'), notation: 'ctrl+x a' },
  { id: 'sessions', keys: chord('l'), notation: 'ctrl+x l' },
  { id: 'newSession', keys: chord('n'), notation: 'ctrl+x n' },
  { id: 'models', keys: chord('m'), notation: 'ctrl+x m' },
];

/* eslint-enable no-restricted-syntax */

/**
 * The strip OpenCode V2 gets (Issue #2966).
 *
 * No session-scoped group. 2.0.18 does bind `ctrl+x g` (Jump to message),
 * `ctrl+x u` (Undo), `ctrl+x r` (Redo) and `ctrl+x c` (Compact) inside a
 * session — all four measured — but on the home screen each types its letter
 * into the composer, exactly as v1's do, and the gate v1 uses is
 * `hasAgentSession`, which nothing fills for v2: session telemetry is recorded
 * by v1's event subscription only. Offered, the four buttons would be disabled
 * for the life of every v2 pane. Scrolling is measured too: `PageUp` /
 * `PageDown` / `Home` / `End` all move the transcript.
 */
const V2_GROUPS: ReadonlyArray<ReadonlyArray<QuickKeyDef>> = [
  V2_DIRECT_KEYS,
  V2_GLOBAL_CHORDS,
  SCROLL_KEYS,
];

/**
 * Which strip each tool gets, keyed by tool id (Issue #2966). A tool with no
 * entry gets nothing at all — the one gate #2046 kept in this component.
 */
const GROUPS_BY_TOOL: Readonly<Partial<Record<CLIToolType, ReadonlyArray<ReadonlyArray<QuickKeyDef>>>>> = {
  opencode: GROUPS,
  'opencode-v2': V2_GROUPS,
};

/**
 * How many keys the disclosure toggle says are hidden underneath (Issue #2106).
 * Derived, so it cannot drift from the groups the way a written-out 17 would.
 */
function countQuickKeys(groups: ReadonlyArray<ReadonlyArray<QuickKeyDef>>): number {
  return groups.reduce((total, group) => total + group.length, 0);
}

/**
 * The quick keys a tool's strip sends, flattened in render order (Issue #2966).
 *
 * Exported for the tests that pin every button's keys to the tool's declared
 * `navigationKeys()` vocabulary — the browser cannot call that, so the pin is
 * what keeps a button from drawing a request the route would answer 400 for.
 *
 * @param cliToolId - CLI tool identifier
 * @returns `{ id, keys }` per button, or an empty array for a tool with no strip
 */
export function opencodeQuickKeyBindings(
  cliToolId: CLIToolType,
): ReadonlyArray<{ id: string; keys: readonly string[] }> {
  return (GROUPS_BY_TOOL[cliToolId] ?? []).flat().map(({ id, keys }) => ({ id, keys }));
}

/**
 * Container width at or above which the key notation is printed (Issue #2131).
 *
 * Declared as a constant so the number is reviewable, but the Tailwind class
 * below MUST spell the same value as a literal: Tailwind 4 scans source text for
 * class names (`src/app/globals.css` limits `@source` to components / app /
 * hooks), so an interpolated `@min-[${N}px]:inline` would generate no CSS at all
 * and the suffix would be hidden at every width. `tests/unit/components/worktree/
 * OpencodeQuickKeys-2131.test.tsx` asserts the literal and the constant agree.
 *
 * The value is where the suffix stops being free rather than a design token.
 * Measured by `tests/e2e/desktop-opencode-quick-keys-2131.spec.ts` on a 1920px
 * desktop: three splits give the strip **428px** of width and one split gives it
 * **1329px**, so 640 is the only decision the two configurations disagree about.
 * What the suffix costs at 428px was measured by putting `inline` back in place
 * of this query and re-running the same spec: the open strip goes 344px → 494px
 * (three extra wrapped rows) and the terminal 497px → 347px.
 */
export const OPENCODE_QUICK_KEYS_NOTATION_MIN_CONTAINER_PX = 640;

export const OpencodeQuickKeys = memo(function OpencodeQuickKeys({
  worktreeId,
  cliToolId,
  instanceId,
  hasAgentSession,
  onKeysSent,
  compact = false,
  collapsible = false,
  layout = 'mobile',
}: OpencodeQuickKeysProps) {
  const t = useTranslations('worktree');
  // Issue #2176: `activeId` and its timer now come from the shared hook — same
  // ref-held id, same clear on the next press and on unmount as #2174 wrote here.
  const { activeKey: activeId, markPressed } = useKeyPressFeedback();
  const send = useSpecialKeys(worktreeId, cliToolId, instanceId, onKeysSent);
  // Issue #2106. Called unconditionally (hooks rule) and for every tool, which
  // is one localStorage read on a PC pane that then ignores the value — the
  // alternative was moving the `cliToolId !== 'opencode'` gate into the mobile
  // caller, i.e. a second copy of the one gate #2046 deliberately kept here.
  const { open: disclosureOpen, toggle: toggleDisclosure } =
    useOpencodeQuickKeysDisclosure(layout);
  const panelId = useId();

  const handleClick = useCallback(
    (def: QuickKeyDef) => {
      markPressed(def.id);
      send([...def.keys]);
    },
    [markPressed, send],
  );

  // Not a feature flag: every binding on this strip belongs to opencode's TUI,
  // so for any other tool there is nothing to render. Issue #2106 keeps the gate
  // here (rather than in the mobile caller) so there is still exactly one of it,
  // which is also what keeps the disclosure toggle from appearing for claude.
  // Issue #2966: the gate is now "has a definition table", which is opencode's
  // and OpenCode V2's — each with its own measured keys.
  const groups = GROUPS_BY_TOOL[cliToolId];
  if (!groups) return null;

  const toolbar = (
    <div
      // Issue #2106: inside the disclosure the rounded muted panel belongs to the
      // wrapper, so the toolbar drops its own background and top padding and
      // becomes the panel's body.
      // Issue #2131: `@container` makes THIS element the query container for the
      // notation suffix below, so the suffix answers to the width the buttons
      // actually wrap in (the split pane's) and not to the viewport's — a
      // 3-split pane and a 1-split pane on the same 1920px desktop must not get
      // the same answer.
      className={`@container flex flex-wrap items-center gap-1.5 ${
        collapsible ? 'px-1.5 pb-1.5' : 'py-1.5 bg-muted rounded-lg'
      }`}
      id={collapsible ? panelId : undefined}
      role="toolbar"
      aria-label={t('opencodeQuickKeys.toolbarLabel')}
      data-testid="opencode-quick-keys"
    >
      {/* Issue #2106: the disclosure's own toggle already names the strip, so
          repeating the caption two lines below it is duplicate label text that
          also costs a wrap slot on a phone. */}
      {collapsible ? null : (
        <span className="text-xs text-muted-foreground mx-2">
          {t('opencodeQuickKeys.caption')}
        </span>
      )}
      {groups.map((group, groupIndex) => (
        <div key={group[0].id} className="flex flex-wrap items-center gap-1.5">
          {groupIndex > 0 ? (
            <span className="w-px h-6 bg-border mx-0.5" aria-hidden="true" />
          ) : null}
          {group.map((def) => {
            const label = t(`opencodeQuickKeys.keys.${def.id}`);
            const disabled = def.sessionScoped === true && !hasAgentSession;
            return (
              <button
                key={def.id}
                type="button"
                disabled={disabled}
                className={`min-h-[44px] px-3 py-2 text-sm font-medium rounded-md
                  border border-border
                  focus:outline-none focus:ring-2 focus:ring-ring
                  transition-colors duration-75
                  disabled:opacity-50 disabled:cursor-not-allowed
                  ${activeId === def.id
                    ? 'bg-accent-500 text-white border-accent-500 scale-95'
                    : 'bg-surface dark:bg-surface-2 hover:bg-muted active:bg-muted disabled:hover:bg-surface'
                  }`}
                aria-label={`${label} (${def.notation})`}
                title={
                  disabled
                    ? t('opencodeQuickKeys.needsSession', { notation: def.notation })
                    : `${label} — ${def.notation}`
                }
                data-testid={`opencode-quick-key-${def.id}`}
                onClick={() => handleClick(def)}
              >
                {label}
                {/* Issue #2131: `compact` (the phone) drops the suffix outright;
                    everyone else keeps it in the DOM and lets the container
                    query decide, so one resize of a split shows or hides it with
                    no re-render. Keep the literal in sync with
                    OPENCODE_QUICK_KEYS_NOTATION_MIN_CONTAINER_PX — Tailwind
                    cannot read the constant. */}
                {compact ? null : (
                  <span className="ml-1.5 text-xs text-muted-foreground hidden @min-[640px]:inline">
                    {def.notation}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );

  // The bare always-open toolbar. No caller takes this branch since Issue #2131
  // put PC behind a disclosure too; it stays because `collapsible` is opt-in and
  // an embedder with its own vertical budget should not be forced into a toggle.
  if (!collapsible) return toolbar;

  return (
    <div className="bg-muted rounded-lg" data-testid="opencode-quick-keys-disclosure">
      <button
        type="button"
        // Issue #1127's tap-target rule: min-h-[44px] + touch-manipulation. This
        // one row is the ENTIRE footprint of the strip while it is closed.
        className="w-full min-h-[44px] flex items-center gap-2 px-3 py-2 text-sm font-medium
          rounded-lg touch-manipulation transition-colors
          hover:bg-surface-2 active:bg-surface-2
          focus:outline-none focus:ring-2 focus:ring-ring"
        aria-expanded={disclosureOpen}
        aria-controls={panelId}
        aria-label={
          disclosureOpen
            ? t('opencodeQuickKeys.hideKeys')
            : t('opencodeQuickKeys.showKeys')
        }
        data-testid="opencode-quick-keys-toggle"
        onClick={toggleDisclosure}
      >
        <ChevronDown
          className={`w-4 h-4 shrink-0 transition-transform duration-150 ${
            disclosureOpen ? '' : '-rotate-90'
          }`}
          aria-hidden="true"
        />
        <span>{t('opencodeQuickKeys.toolbarLabel')}</span>
        <span className="ml-auto text-xs text-muted-foreground">{countQuickKeys(groups)}</span>
      </button>
      {disclosureOpen ? toolbar : null}
    </div>
  );
});


// ===========================================================================
// Issue #2297: the model chords, on the chat surface's dialog card
// ===========================================================================

/**
 * The subset of this strip that changes the MODEL, in render order.
 *
 * `variant` (`ctrl+t`) cycles the active model's variant with no dialog, and
 * `models` (`ctrl+x m`) opens the model picker. `commands` (`ctrl+p`) comes
 * along because opencode's own footer advertises it as the way to anything the
 * two above do not reach, and because it is the one key on this list that is
 * safe from every state.
 *
 * Read out of each tool's own strip ({@link GROUPS} for v1, {@link V2_GROUPS}
 * for v2 since Issue #2983) rather than rewritten, so the notation, the leader
 * and the "one request, two entries" chord discipline cannot drift between the
 * terminal footer and the chat card.
 * `f2` (`model_cycle_recent`) is still absent for #2046's reason: it switches
 * models with no confirmation and could not be measured.
 */
const MODEL_KEY_IDS: ReadonlyArray<string> = ['variant', 'models', 'commands'];

/**
 * Pick {@link MODEL_KEY_IDS} out of a tool's quick-key strip, in that order
 * (Issue #2983: v1 and v2 each read their OWN table, so v2's notation is never
 * written twice).
 */
function pickModelKeys(groups: ReadonlyArray<ReadonlyArray<QuickKeyDef>>): ReadonlyArray<QuickKeyDef> {
  return MODEL_KEY_IDS.map((id) => {
    const def = groups.flat().find((entry) => entry.id === id);
    // Unreachable while MODEL_KEY_IDS names entries of every table below;
    // throwing rather than filtering makes a rename a build-time failure
    // instead of a strip that quietly loses a button.
    if (!def) throw new Error(`OpencodeQuickKeys: unknown model key id ${id}`);
    return def;
  });
}

/**
 * OpenCode V2's model keys close the open dialog first (Issue #2983).
 *
 * The card is only ever on screen while a dialog is (#2971 reads every v2
 * picker and the palette as `waiting` / `opencode_modal_overlay`), and on
 * `opencode2` 2.0.18 none of the three keys reaches THROUGH one — measured at
 * 80x200 on a private tmux socket (`tests/fixtures/opencode-v2-model-keys-2983/`):
 * `ctrl+p` and `ctrl+t` inside `Select model` change nothing, `ctrl+t` inside
 * `Commands` changes nothing, and `ctrl+x m` inside `Commands` types `m` into
 * its filter. With `Escape` sent first, 100 ms ahead like every other entry,
 * each one does what it says from inside a dialog and from the home screen.
 */
function closeDialogFirst(def: QuickKeyDef): QuickKeyDef {
  return { ...def, keys: ['Escape', ...def.keys] };
}

/**
 * Which model keys each tool's dialog card gets, keyed by tool id — the same
 * shape as {@link GROUPS_BY_TOOL}. A tool with no entry gets nothing.
 */
const MODEL_KEYS_BY_TOOL: Readonly<Partial<Record<CLIToolType, ReadonlyArray<QuickKeyDef>>>> = {
  opencode: pickModelKeys(GROUPS),
  'opencode-v2': pickModelKeys(V2_GROUPS).map(closeDialogFirst),
};

/**
 * Whether the card may draw `cliToolId`'s model keys over `frame` (Issue #2983).
 *
 * v1 is unconditional, as it was. v2 needs a picker or the palette on the pane
 * — the title row #2971's detector reads — because its keys lead with `Escape`,
 * and the other two v2 screens that raise this card must never receive one:
 * the approval strip (`Allow once   Always allow   Reject`) and the question
 * form (`esc dismiss`) are answers, not overlays to close.
 */
function offersModelKeys(cliToolId: CLIToolType, frame: string | null | undefined): boolean {
  if (cliToolId === 'opencode-v2') {
    return frame != null && findOpencodeV2DialogTitle(stripAnsi(frame)) !== null;
  }
  return MODEL_KEYS_BY_TOOL[cliToolId] !== undefined;
}

/**
 * The model keys the card sends for `cliToolId` over `frame`, in render order
 * (Issue #2983) — empty when the card draws none. Exported for the tests that
 * pin every key to the tool's declared `navigationKeys()` vocabulary.
 *
 * @param cliToolId - CLI tool identifier
 * @param frame - The pane the card is drawn over (v2 reads its dialog title)
 * @returns `{ id, keys }` per button
 */
export function opencodeModelKeyBindings(
  cliToolId: CLIToolType,
  frame?: string | null,
): ReadonlyArray<{ id: string; keys: readonly string[] }> {
  if (!offersModelKeys(cliToolId, frame)) return [];
  return (MODEL_KEYS_BY_TOOL[cliToolId] ?? []).map(({ id, keys }) => ({ id, keys }));
}

/**
 * The one key sequence the phone's model button must send for `cliToolId` over
 * `frame`, or `[]` when the caller's `/model` is the right answer (Issue
 * #4707-1).
 *
 * Read out of the tables this module already owns, so the phone cannot drift
 * from the card: {@link MODEL_KEYS_BY_TOOL} for a picker / palette (v2's keys
 * lead with the `Escape` that closes it, #2983), {@link GROUPS_BY_TOOL} for
 * v2's other screens (the same `models` chord without the `Escape`, which would
 * be an answer on the approval strip or the question form), and
 * {@link offersModelKeys} for the gate. No key is written here, and a tool with
 * no strip answers `[]`.
 *
 * ## OpenCode V2 decides the SCREEN in the product's own order (review P1-1)
 *
 * `frame` is the whole pane, history included, so a title-like history row
 * (`Commands        esc`) can sit above an approval strip or a question form the
 * pane is actually blocked on. Reading the title alone would then send the
 * `Escape`-led picker chord, and an `Escape` there ANSWERS the prompt (#2945).
 * The server's `opencodeV2StatusDetector.detectDialog` settles this by order —
 * permission, then question, then a title row — so this reads the same order
 * from the same measured declaration, {@link OPENCODE_V2_LIVE_REGION}'s
 * `dialogTop` marker (the `△ Permission required` / `┃  Questions` heading),
 * BEFORE {@link offersModelKeys} (the title row). When the heading is on the
 * pane the chord is the plain one, whatever title rows share it. The card
 * (`OpencodeModelKeys` / `offersModelKeys`) is deliberately left as it is: its
 * coexistence is tracked separately, not changed here.
 *
 * That order is applied for every tool the tables give a `models` key, not by
 * naming v2: v1's approval dialog does not draw the v2 heading (`Allow once
 * Allow always Reject`, no `△ Permission required`), so its marker never
 * matches a v1 frame and v1 keeps its unconditional chord (#2357) — no new
 * tool-id comparison is written to ask the question.
 *
 * @param cliToolId - CLI tool identifier
 * @param frame - The pane the button acts on (v2 reads its dialog titles)
 * @returns Keys for one `/special-keys` request, or `[]` for `/model`
 */
export function opencodeModelPickerKeys(
  cliToolId: CLIToolType,
  frame?: string | null,
): readonly string[] {
  const cardKeys = MODEL_KEYS_BY_TOOL[cliToolId];
  if (cardKeys === undefined) return [];
  const models = cardKeys.find((def) => def.id === 'models');
  if (models === undefined) return [];

  // The product's order: an answerable screen outranks a title row (P1-1), so
  // its own heading is asked first. When it is on the pane the chord is the
  // plain one whatever title rows share it.
  if (opencodeV2AnswerableScreenOnPane(frame)) return plainModelsKeys(cliToolId);
  if (offersModelKeys(cliToolId, frame)) return models.keys;
  return plainModelsKeys(cliToolId);
}

/** A tool's `models` chord WITHOUT the Escape — the answerable screens' chord. */
function plainModelsKeys(cliToolId: CLIToolType): readonly string[] {
  const plain = GROUPS_BY_TOOL[cliToolId]?.flat().find((def) => def.id === 'models');
  return plain === undefined ? [] : plain.keys;
}

/**
 * Whether an approval strip or question form is on `frame` (review P1-1),
 * browser-safely.
 *
 * This is the declaration the server's detection already locates its live
 * region with — `OPENCODE_V2_LIVE_REGION.dialogTop` matches the `△ Permission
 * required` and `┃  Questions` heading rows and nothing a picker draws — read
 * over the same `contentLines` `normalizeFrame` builds (ANSI stripped, TUI
 * frame compacted, trailing blank padding dropped). It is the answerable pair
 * the server decides BEFORE a title row, so the phone asks it first.
 *
 * @param frame - The raw pane (`capture-pane -e`)
 */
function opencodeV2AnswerableScreenOnPane(frame: string | null | undefined): boolean {
  const dialogTop = OPENCODE_V2_LIVE_REGION.dialogTop;
  if (frame == null || dialogTop === undefined) return false;
  const lines = normalizeTuiFrameForDetection(stripAnsi(frame)).split('\n');
  let last = lines.length - 1;
  while (last >= 0 && lines[last].trim() === '') last--;
  const contentLines = lines.slice(0, last + 1);
  return dialogTop.locate({ raw: frame, contentLines }) !== null;
}

export interface OpencodeModelKeysProps {
  worktreeId: string;
  /**
   * Rendered for `'opencode'`, and for `'opencode-v2'` while `frame` shows one
   * of its dialogs (Issue #2983); anything else renders nothing at all.
   */
  cliToolId: CLIToolType;
  /** The pane the card is drawn over. Read for OpenCode V2 only. */
  frame?: string | null;
  /** Agent instance id. Defaults to the primary instance (`=== cliToolId`). */
  instanceId?: string;
  /** Trigger an immediate terminal refresh after the keys are sent. */
  onKeysSent?: () => void;
}

/**
 * opencode's model keys, for the chat surface's dialog card (Issue #2297).
 *
 * opencode is the one tool with no numbered `/model` at all: switching models is
 * `ctrl+t` or a `ctrl+x` leader chord, and the chat surface published neither —
 * a selection list there got ▲▼ Enter Esc like every other tool, which navigates
 * the overlay that is open and cannot open the one the user wants. This is the
 * three keys that can, on the card, next to the frame they act on.
 *
 * NOT the full seventeen-key strip. That one is a terminal-footer control with a
 * disclosure and a measured 378px phone footprint (#2106 / #2131); this is three
 * buttons inside a card that is already `shrink-0` on a phone. The session-scoped
 * chords are deliberately not among them — they are the ones opencode ignores
 * before its first turn, and this card has no `hasAgentSession` to gate on.
 *
 * The chord discipline is `OpencodeQuickKeys`': `['C-x', 'm']` is ONE request
 * with TWO entries, which `sendSpecialKeys()` delivers 100 ms apart, inside
 * opencode's 2000 ms `leader_timeout`.
 *
 * OpenCode V2 (Issue #2983) gets the same three from its own table, drawn only
 * while one of its pickers or the palette is open and sent after an `Escape`
 * that closes it — see {@link closeDialogFirst} and {@link offersModelKeys}.
 */
export const OpencodeModelKeys = memo(function OpencodeModelKeys({
  worktreeId,
  cliToolId,
  frame,
  instanceId,
  onKeysSent,
}: OpencodeModelKeysProps) {
  const t = useTranslations('worktree');
  const { activeKey: activeId, markPressed } = useKeyPressFeedback();
  const send = useSpecialKeys(worktreeId, cliToolId, instanceId, onKeysSent);

  const handleClick = useCallback(
    (def: QuickKeyDef) => {
      markPressed(def.id);
      send([...def.keys]);
    },
    [markPressed, send],
  );

  const modelKeys = MODEL_KEYS_BY_TOOL[cliToolId];
  if (!modelKeys || !offersModelKeys(cliToolId, frame)) return null;

  return (
    <div
      data-testid="opencode-model-keys"
      role="toolbar"
      aria-label={t('selectionKeys.opencodeToolbarLabel')}
      className="flex flex-wrap items-center gap-1.5 rounded-lg bg-muted px-2 py-1.5"
    >
      <span className="text-xs text-muted-foreground">{t('selectionKeys.opencodeCaption')}</span>
      {modelKeys.map((def) => {
        const label = t(`opencodeQuickKeys.keys.${def.id}`);
        return (
          <button
            key={def.id}
            type="button"
            data-testid={`opencode-model-key-${def.id}`}
            aria-label={`${label} (${def.notation})`}
            title={`${label} — ${def.notation}`}
            onClick={() => handleClick(def)}
            className={`min-h-[44px] rounded-md border border-border px-3 py-2 text-sm font-medium transition-colors duration-75 touch-manipulation focus:outline-none focus:ring-2 focus:ring-ring ${
              activeId === def.id
                ? 'border-accent-500 bg-accent-500 text-white scale-95'
                : 'bg-surface hover:bg-muted active:bg-muted dark:bg-surface-2'
            }`}
          >
            {label}
            <span className="ml-1.5 text-xs text-muted-foreground">{def.notation}</span>
          </button>
        );
      })}
    </div>
  );
});

export default OpencodeQuickKeys;
