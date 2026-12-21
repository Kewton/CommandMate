/**
 * TerminalDisplay Component
 *
 * Displays terminal output with ANSI color support and XSS prevention
 * Uses sanitizeTerminalOutput for security
 */

'use client';

import React, { useEffect, useRef, useState, useMemo, memo, useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowUp, ArrowDown } from 'lucide-react';
import { sanitizeTerminalOutput } from '@/lib/security/sanitize';
import { MAX_TERMINAL_OUTPUT_LENGTH } from '@/config/terminal-output-config';
import { computeTerminalUpdate } from '@/lib/terminal/terminal-diff';
import { normalizeTerminalOutputForDisplay } from '@/lib/terminal/terminal-display-normalizer';
import { normalizeOpencodeTerminalOutputForDisplay } from '@/lib/terminal-display-normalize';
import { useTerminalScroll } from '@/hooks/useTerminalScroll';
import { useTerminalSearch } from '@/hooks/useTerminalSearch';
import { TerminalSearchBar } from '@/components/worktree/TerminalSearchBar';
import {
  TERMINAL_SEARCH_OPEN_EVENT,
  shouldOpenTerminalSearchForSplit,
} from '@/lib/terminal-search-event';
import {
  measureTerminalFrameColumns,
  type TerminalDisplayDensity,
  type TerminalWrapMode,
} from '@/config/terminal-display-compaction';

/**
 * Props for TerminalDisplay component
 */
export interface TerminalDisplayProps {
  /** Terminal output text (may contain ANSI escape codes) */
  output: string;
  /** Whether the terminal session is currently active */
  isActive: boolean;
  /**
   * Issue #842: true while the pane is performing its initial attach (before the
   * first /current-output response). Used to render a "loading" placeholder and
   * to suppress the "session ended" placeholder during load / not-started states.
   */
  attaching?: boolean;
  /** Whether Claude is currently thinking/processing */
  isThinking?: boolean;
  /** Initial auto-scroll state (default: true) */
  autoScroll?: boolean;
  /** Callback when auto-scroll state changes */
  onScrollChange?: (enabled: boolean) => void;
  /** Disable auto-follow on new content (for TUI tools like OpenCode) */
  disableAutoFollow?: boolean;
  /**
   * Issue #1172: opt-in display-only compression of layout blank rows for
   * Claude/Codex 1000-row panes. When true, the rendered/searched/scrolled text
   * is derived from `normalizeTerminalOutputForDisplay(output)`; the raw `output`
   * (and every consumer of it) is untouched. Default false — no other CLI's
   * display changes.
   */
  compactTuiLayoutPadding?: boolean;
  /**
   * Issue #2049: while compacting, keep visually-blank rows that paint columns
   * with a background colour. opencode draws its `ctrl+p` palette and model
   * picker as a background-painted panel whose separator rows carry no glyphs;
   * without this they read as layout padding and the panel loses its top band
   * and section separators. Ignored unless `compactTuiLayoutPadding` is true.
   * Default false — claude / codex keep the exact Issue #1172 rule.
   */
  preservePaintedPanelRows?: boolean;
  /**
   * Issue #2047: how the pane lays the frame out horizontally.
   *
   * `'viewport'` (default, and what every caller did before #2047) re-wraps rows
   * at the pane's own width. `'frame'` gives the output block the frame's own
   * measured column count in `ch` and lets the pane scroll sideways, so a TUI's
   * boxes and gutters stay aligned on a screen narrower than the capture.
   *
   * Display only, like the compaction flags above: `output` and every consumer
   * of it are untouched, and the value is measured from the frame in hand rather
   * than read from the tmux geometry config, so the two never have to agree.
   */
  wrapMode?: TerminalWrapMode;
  /**
   * Issue #2510: glyph size. `'regular'` (default, every pre-#2510 caller) is
   * `text-sm` with `p-4`; `'compact'` is `text-xs` with `p-2`, for a pane that
   * has to show a 200-column frame in a half-width `/sessions` tile.
   *
   * A prop rather than a `className` override: `text-sm` and `text-xs` in one
   * class list are resolved by stylesheet order, not by the order written, so a
   * caller's `text-xs` would silently lose.
   */
  density?: TerminalDisplayDensity;
  /**
   * Issue #2823: the search bar's top offset class. Replaces the default
   * `top-2` (two `top-*` classes resolve by stylesheet order, as `density`
   * notes). The phone passes a lower one so the bar opens below its pill.
   */
  searchBarTopClassName?: string;
  /**
   * Issue #4910: the split this display belongs to. A targeted
   * `terminal-search-open` opens only the display with the same index; a display
   * without one (phone, `/sessions` tile) answers only no-target events.
   */
  splitIndex?: number;
  /** Additional CSS classes */
  className?: string;
}

/**
 * Thinking indicator component
 */
function ThinkingIndicator() {
  return (
    <div
      data-testid="thinking-indicator"
      className="flex items-center gap-2 py-2 px-1 text-gray-400"
    >
      <span className="flex gap-1">
        <span className="animate-pulse delay-0">.</span>
        <span className="animate-pulse delay-150">.</span>
        <span className="animate-pulse delay-300">.</span>
      </span>
      <span className="text-sm">Thinking</span>
    </div>
  );
}

/**
 * Terminal display component with ANSI color support
 *
 * @example
 * ```tsx
 * <TerminalDisplay
 *   output={terminalOutput}
 *   isActive={true}
 *   isThinking={true}
 *   onScrollChange={(enabled) => console.log('Auto-scroll:', enabled)}
 * />
 * ```
 */
export const TerminalDisplay = memo(function TerminalDisplay({
  output,
  isActive,
  attaching = false,
  isThinking = false,
  autoScroll: initialAutoScroll = true,
  onScrollChange,
  disableAutoFollow = false,
  compactTuiLayoutPadding = false,
  preservePaintedPanelRows = false,
  wrapMode = 'viewport',
  density = 'regular',
  searchBarTopClassName = 'top-2',
  splitIndex,
  className = '',
}: TerminalDisplayProps) {
  // Issue #2445: the two #842 placeholders were the last Japanese string literals
  // on this surface. `terminal.sessionEnded` is shared with the chat surface's
  // own ended banner, so the two screens cannot end up saying different things
  // about the same dead session.
  const t = useTranslations('worktree');
  const { scrollRef, autoScroll, handleScroll, scrollToBottom, scrollToTop } =
    useTerminalScroll({
      initialAutoScroll,
      onAutoScrollChange: onScrollChange,
    });

  // Issue #1172: `rawOutput` stays authoritative for lifecycle (attaching /
  // never-started / ended). `displayOutput` is the opt-in compacted text that
  // drives rendering, search, diffing and auto-scroll. When compaction is off
  // (default) they are identical, so non-Claude/Codex panes render byte-for-byte
  // as before. Because JS strings compare by value, a raw-only frame change that
  // yields an identical `displayOutput` is `Object.is`-equal here, so downstream
  // memos/effects do not re-render, re-search or re-scroll.
  const rawOutput = output ?? '';
  const displayOutput = useMemo(() => {
    if (!compactTuiLayoutPadding) return rawOutput;
    // Issue #2049: same collapse rule, but opencode's painted panel rows count
    // as structure instead of padding.
    return preservePaintedPanelRows
      ? normalizeOpencodeTerminalOutputForDisplay(rawOutput)
      : normalizeTerminalOutputForDisplay(rawOutput);
  }, [compactTuiLayoutPadding, preservePaintedPanelRows, rawOutput]);

  // Issue #2047: in `frame` mode the output block is given the frame's OWN width
  // so its rows stay column-aligned on a screen narrower than the capture, and
  // the pane scrolls sideways instead of re-wrapping. `min-width` rather than
  // `width` so a phone WIDER than the frame still fills its pane.
  //
  // Measured from `displayOutput`, i.e. after compaction — compaction only
  // removes whole rows, never columns, so the widest row is the same either way,
  // but reading the same string the renderer reads keeps them from diverging.
  const frameStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (wrapMode !== 'frame') return undefined;
    return { minWidth: `${measureTerminalFrameColumns(displayOutput)}ch` };
  }, [wrapMode, displayOutput]);

  // [Issue #47] Terminal search - scrollRef is reused as containerRef
  const {
    isOpen: isSearchOpen,
    query: searchQuery,
    matchCount,
    currentIndex: searchCurrentIndex,
    isAtMaxMatches,
    openSearch,
    closeSearch,
    setQuery: setSearchQuery,
    nextMatch,
    prevMatch,
  } = useTerminalSearch({ output: displayOutput, containerRef: scrollRef });

  // [Issue #47] Ctrl+F / Cmd+F handler to open search (suppresses browser find)
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
        e.preventDefault();
        openSearch();
      }
    },
    [openSearch]
  );

  // [Issue #47 / #4910] Listen for custom event from terminal header search button
  useEffect(() => {
    const handler = (event: Event) => {
      if (!shouldOpenTerminalSearchForSplit(event, splitIndex)) return;
      openSearch();
    };
    window.addEventListener(TERMINAL_SEARCH_OPEN_EVENT, handler);
    return () => window.removeEventListener(TERMINAL_SEARCH_OPEN_EVENT, handler);
  }, [openSearch, splitIndex]);

  const searchBarRef = useRef<HTMLDivElement>(null);

  // Issue #4910: TerminalSearchBar focuses its input on mount, but the header's
  // "…" menu restores focus to its trigger on its own 0ms timer as Radix
  // closes. Re-assert the input after that timer (nested so it runs after
  // Radix's, regardless of which was queued first) so a search opened from
  // either entry point lands in this pane's input.
  useEffect(() => {
    if (!isSearchOpen) return;
    let inner: ReturnType<typeof setTimeout> | null = null;
    const outer = setTimeout(() => {
      inner = setTimeout(() => {
        searchBarRef.current?.querySelector('input')?.focus();
      }, 0);
    }, 0);
    return () => {
      clearTimeout(outer);
      if (inner !== null) clearTimeout(inner);
    };
  }, [isSearchOpen]);

  // Issue #1120: selection-preserving rendering. Instead of replacing the entire
  // innerHTML on every update (which clears any active text selection), we diff
  // the previous vs. next raw output and, on a clean append, push a NEW keyed
  // chunk. React leaves the already-rendered chunk DOM (and any selection inside
  // it) untouched and only mounts the appended node. Divergence falls back to a
  // full replace (single fresh chunk).
  const MAX_RENDERED_CHUNKS = 400;
  const [renderedChunks, setRenderedChunks] = useState<Array<{ key: number; html: string }>>(() =>
    displayOutput ? [{ key: 0, html: sanitizeTerminalOutput(displayOutput) }] : []
  );
  const prevOutputRef = useRef(displayOutput);
  const chunkKeyRef = useRef(0);

  useEffect(() => {
    const update = computeTerminalUpdate(prevOutputRef.current, displayOutput);
    prevOutputRef.current = displayOutput;
    if (update.mode === 'noop') return;

    // Issue #1674: `sanitizeTerminalOutput` now keeps the TAIL of oversized input.
    // For a full frame that is exactly right, but an appended delta longer than
    // the cap would lose its own head and punch a hole between the previously
    // rendered chunk and the new one. Fall back to a full replace so what is
    // rendered always stays a contiguous suffix of the output. (A delta this
    // large means the pane was rewritten wholesale anyway.)
    const isOversizedAppend =
      update.mode === 'append' && update.appended.length > MAX_TERMINAL_OUTPUT_LENGTH;

    if (update.mode === 'append' && !isOversizedAppend) {
      setRenderedChunks((prev) => {
        chunkKeyRef.current += 1;
        // Coalesce back to a single chunk if the DOM node count grows unbounded.
        if (prev.length >= MAX_RENDERED_CHUNKS) {
          return [{ key: chunkKeyRef.current, html: sanitizeTerminalOutput(displayOutput) }];
        }
        return [...prev, { key: chunkKeyRef.current, html: sanitizeTerminalOutput(update.appended) }];
      });
      return;
    }

    // replace
    chunkKeyRef.current += 1;
    setRenderedChunks(
      displayOutput ? [{ key: chunkKeyRef.current, html: sanitizeTerminalOutput(displayOutput) }] : []
    );
  }, [displayOutput]);

  // Issue #842: distinguish "loading (attaching)" / "not-started" / "ended" so an
  // empty terminal does not ambiguously read as a dead session. We only show the
  // "session ended" placeholder once a session that was actually active becomes
  // inactive with no output — never during initial attach or for a never-started
  // pane (which would otherwise read as a spurious "ended" state).
  const [hasBeenActive, setHasBeenActive] = useState(false);
  useEffect(() => {
    if (attaching) {
      // A fresh attach (mount or worktree/CLI switch) resets the lifecycle.
      setHasBeenActive(false);
    } else if (isActive) {
      setHasBeenActive(true);
    }
  }, [attaching, isActive]);

  const isEmptyOutput = !output;
  const showLoadingPlaceholder = isEmptyOutput && attaching;
  const showEndedPlaceholder =
    isEmptyOutput && !attaching && !isActive && hasBeenActive;

  // Issue #379: Track when we need to scroll to top on next content arrival.
  // When switching to a disableAutoFollow tab (OpenCode), the content is cleared then
  // reloaded asynchronously. We set this flag so that once the content arrives,
  // we scroll to top exactly once (allowing the user to scroll freely after).
  const needsScrollToTopRef = useRef(false);

  useEffect(() => {
    if (disableAutoFollow) {
      needsScrollToTopRef.current = true;
    }
  }, [disableAutoFollow]);

  // Auto-scroll effect when output changes
  // Issue #131: Use 'instant' to prevent scroll animation during worktree switching
  // Issue #379: Skip for TUI tools (OpenCode) where auto-following hides top menus
  useEffect(() => {
    if (!scrollRef.current) return;

    // Issue #379: Scroll to top once when content first arrives in disableAutoFollow mode
    if (needsScrollToTopRef.current && disableAutoFollow && displayOutput) {
      scrollRef.current.scrollTo({ top: 0, behavior: 'instant' });
      needsScrollToTopRef.current = false;
      return;
    }

    if (!disableAutoFollow && autoScroll) {
      scrollRef.current.scrollTo({
        top: scrollRef.current.scrollHeight,
        behavior: 'instant',
      });
    }
    // Issue #1172: keyed on displayOutput (not raw output) so a raw-only frame
    // change that compacts to an identical display does not re-trigger scroll.
  }, [renderedChunks, displayOutput, autoScroll, disableAutoFollow, scrollRef]);

  // Memoized CSS classes for performance
  const containerClasses = useMemo(
    () =>
      [
        // Base terminal styling
        'terminal',
        'font-mono',
        // Issue #2510: `compact` sets the frame smaller so a tile shows more of
        // its columns before the sideways scroll is needed. `ch` in `frameStyle`
        // follows the font, so the frame width stays exact in both.
        density === 'compact' ? 'text-xs' : 'text-sm',
        density === 'compact' ? 'p-2' : 'p-4',
        'rounded-lg',
        'overflow-y-auto',
        // Issue #2047: `frame` mode gives the output block a fixed `ch` width, so
        // the pane has to be able to scroll to the far end of it. `viewport`
        // mode keeps the pre-#2047 clip.
        wrapMode === 'frame' ? 'overflow-x-auto' : 'overflow-x-hidden',
        // Dark theme
        'bg-gray-900',
        'text-gray-300',
        // Border
        'border',
        'border-gray-700',
        // Height - flex container will control actual height
        'h-full',
        // Active state — Issue #1079: the flashy full-perimeter accent border is
        // gone (focus is now expressed subtly on the pane card). The `active`
        // marker class is kept for behavior/tests.
        isActive ? 'active' : '',
        // Custom classes
        className,
      ]
        .filter(Boolean)
        .join(' '),
    [isActive, className, wrapMode, density]
  );

  // Issue #1079: the scroll FAB stays subtle while idle and reveals to full
  // opacity on scroll activity (then fades back) and on hover/focus, so it never
  // competes with the terminal output but is always reachable.
  const [scrollActive, setScrollActive] = useState(false);
  const scrollActivityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revealScrollButton = useCallback(() => {
    setScrollActive(true);
    if (scrollActivityTimerRef.current) clearTimeout(scrollActivityTimerRef.current);
    scrollActivityTimerRef.current = setTimeout(() => setScrollActive(false), 1500);
  }, []);
  useEffect(
    () => () => {
      if (scrollActivityTimerRef.current) clearTimeout(scrollActivityTimerRef.current);
    },
    []
  );
  const handleScrollWithReveal = useCallback(() => {
    handleScroll();
    revealScrollButton();
  }, [handleScroll, revealScrollButton]);

  const scrollFabClass = [
    'absolute bottom-4 right-4 flex items-center justify-center h-9 w-9 rounded-full',
    'bg-surface/80 backdrop-blur border border-border text-muted-foreground shadow-lg',
    'transition-opacity hover:text-surface-foreground hover:opacity-100 focus-visible:opacity-100',
    'focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
    // Idle stays muted (auto-fade intent) but discoverable; reveals on scroll/hover.
    scrollActive ? 'opacity-100' : 'opacity-60',
  ].join(' ');

  return (
    <div className="relative h-full flex flex-col">
      {/* [Issue #47] Terminal search bar overlay */}
      {isSearchOpen && (
        <div ref={searchBarRef} className={`absolute ${searchBarTopClassName} right-2 z-10`}>
          <TerminalSearchBar
            query={searchQuery}
            onQueryChange={setSearchQuery}
            matchCount={matchCount}
            currentIndex={searchCurrentIndex}
            onNext={nextMatch}
            onPrev={prevMatch}
            onClose={closeSearch}
            isAtMaxMatches={isAtMaxMatches}
          />
        </div>
      )}

      <div
        ref={scrollRef}
        role="log"
        aria-live="polite"
        aria-label="Terminal output"
        className={containerClasses}
        onScroll={handleScrollWithReveal}
        onKeyDown={handleKeyDown}
        tabIndex={0}
      >
        {/* Terminal output with sanitized HTML. Issue #1120: rendered as keyed
            append-only chunks so text selection survives streaming updates. */}
        <div
          className={
            wrapMode === 'frame'
              ? 'whitespace-pre w-max'
              : 'whitespace-pre-wrap break-words'
          }
          style={frameStyle}
        >
          {renderedChunks.map((chunk) => (
            <span key={chunk.key} dangerouslySetInnerHTML={{ __html: chunk.html }} />
          ))}
        </div>

        {/* Issue #842: empty-state placeholders clarify loading vs. ended. */}
        {showLoadingPlaceholder && (
          <div
            data-testid="terminal-loading-placeholder"
            className="flex h-full items-center justify-center px-4 text-center text-sm text-gray-500 select-none"
          >
            {t('terminal.loading')}
          </div>
        )}
        {showEndedPlaceholder && (
          <div
            data-testid="terminal-ended-placeholder"
            className="flex h-full items-center justify-center px-4 text-center text-sm text-gray-500 select-none"
          >
            {t('terminal.sessionEnded')}
          </div>
        )}

        {/* Thinking indicator */}
        {isActive && isThinking && <ThinkingIndicator />}
      </div>

      {/* Issue #1079: icon-only circular scroll FAB. Shows an up arrow at the
          bottom (jump to top) or a down arrow when scrolled up (jump to bottom). */}
      {autoScroll ? (
        <button
          type="button"
          onClick={scrollToTop}
          className={scrollFabClass}
          aria-label="Scroll to top"
        >
          <ArrowUp size={16} aria-hidden="true" />
        </button>
      ) : (
        <button
          type="button"
          onClick={scrollToBottom}
          className={scrollFabClass}
          aria-label="Scroll to bottom"
        >
          <ArrowDown size={16} aria-hidden="true" />
        </button>
      )}
    </div>
  );
});

export default TerminalDisplay;
