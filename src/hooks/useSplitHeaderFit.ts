/**
 * Width fitting for a split's 30px title bar (Issue #4873 r4).
 *
 * The title bar is a real container: its fixed contents (selector, the
 * Terminal/Chat toggle, model and usage chips, role status) and its optional
 * operations (role restart, note, End ×, search, maximize) share one row,
 * clipped by the header's `overflow-x-clip`. Fixed container thresholds gave
 * up controls by width alone and still overflowed when a user alias, a stale
 * role mark, a translation or a font changed the row's real needs.
 *
 * This hook measures the row itself instead. Until the first ResizeObserver
 * delivery says how wide the row is, every arbitrary operation stays hidden
 * (display:none) so a clipped control cannot be focused before the fit is
 * known. Once measured, operations are given up in priority order —
 *
 *   role restart → note → End × → search → maximize
 *
 * — one at a time until the row fits. Every step is kept until the width or
 * content changes, so a failed reveal cannot bounce back and forth at the
 * fold (the `minHidden` floor is the anti-oscillation guard). The row's own
 * width and a MutationObserver on its content re-run the measurement when
 * the pane resizes, a child appears/disappears, or text changes; fonts are
 * watched too, so a late web font cannot leave a stale fit.
 *
 * The caller applies the returned set as `display:none` to the controls (and
 * their Tooltip wrappers) and keeps every action reachable from the selector
 * and "…" menus. The "…" trigger itself is outside this list: it is always
 * positioned at the right edge and its width is reserved by the row padding.
 *
 * @module hooks/useSplitHeaderFit
 */

'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';

/** The arbitrary title-bar operations, in the order they are given up. */
export const SPLIT_HEADER_HIDE_ORDER = [
  'roleRestart',
  'note',
  'end',
  'search',
  'maximize',
] as const;

export type SplitHeaderOperation = (typeof SPLIT_HEADER_HIDE_ORDER)[number];

/** Number of hide steps: 0 shows all operations, 5 hides all of them. */
export const SPLIT_HEADER_HIDDEN_MAX = SPLIT_HEADER_HIDE_ORDER.length;

const NO_HIDDEN_OPERATIONS: ReadonlySet<SplitHeaderOperation> = new Set();

/** The operations hidden at `hiddenCount` (first entries of the hide order). */
export function hiddenSplitHeaderOperations(
  hiddenCount: number,
): ReadonlySet<SplitHeaderOperation> {
  const count = Math.max(0, Math.min(SPLIT_HEADER_HIDDEN_MAX, hiddenCount));
  return new Set(SPLIT_HEADER_HIDE_ORDER.slice(0, count));
}

export interface UseSplitHeaderFitOptions {
  /** The clipped title bar whose width is observed. */
  headerRef: React.RefObject<HTMLElement | null>;
  /** The flex row holding the controls; its scrollWidth/clientWidth is the fit signal. */
  rowRef: React.RefObject<HTMLElement | null>;
  /** False in the lone split's action bar (#3592), where the title bar is not drawn. */
  enabled: boolean;
  /** Visible inputs whose change may alter the row's content widths. */
  contentKey: string;
}

export interface SplitHeaderFit {
  hiddenOperations: ReadonlySet<SplitHeaderOperation>;
  hiddenCount: number;
}

interface FitState {
  /** True once the ResizeObserver has delivered the header width at least once. */
  ready: boolean;
  /** Number of operations hidden (0..SPLIT_HEADER_HIDDEN_MAX). */
  hidden: number;
  /**
   * Hysteresis floor: the smallest hidden count proven necessary at this
   * width/content. Reveals never go below it until the geometry changes, so a
   * step that has just overflowed is not immediately retried.
   */
  minHidden: number;
  /** Needs a measurement pass in the layout effect. */
  dirty: boolean;
}

const INITIAL_STATE: FitState = {
  ready: false,
  hidden: SPLIT_HEADER_HIDDEN_MAX,
  minHidden: 0,
  dirty: false,
};

export function useSplitHeaderFit({
  headerRef,
  rowRef,
  enabled,
  contentKey,
}: UseSplitHeaderFitOptions): SplitHeaderFit {
  const [fit, setFit] = useState<FitState>(INITIAL_STATE);
  const lastContentKey = useRef(contentKey);

  // The action bar has no title bar to fit; do not carry a hidden state over
  // when a split moves between the two shapes.
  useEffect(() => {
    if (!enabled) {
      setFit((prev) => (prev === INITIAL_STATE ? prev : INITIAL_STATE));
    }
  }, [enabled]);

  // Width/content changes reopen the search for the smallest hidden count;
  // during the initial render (before the first ResizeObserver delivery) the
  // initial all-hidden state stays untouched.
  useEffect(() => {
    if (lastContentKey.current === contentKey) return;
    lastContentKey.current = contentKey;
    if (!enabled) return;
    setFit((prev) => (prev.ready ? { ...prev, minHidden: 0, dirty: true } : prev));
  }, [contentKey, enabled]);

  useEffect(() => {
    if (!enabled) return;
    const header = headerRef.current;
    const row = rowRef.current;
    if (!header || !row) return;

    let disposed = false;
    let delivered = false;
    let lastWidth: number | null = null;
    const markChanged = (): void => {
      if (disposed) return;
      setFit((prev) => (prev.ready ? { ...prev, minHidden: 0, dirty: true } : prev));
    };

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'undefined') {
      // Environments without ResizeObserver (jsdom tests): measure right away
      // rather than leaving every operation hidden forever.
      setFit((prev) => ({ ...prev, ready: true, minHidden: 0, dirty: true }));
    } else {
      observer = new ResizeObserver((entries) => {
        if (disposed) return;
        const width =
          entries[entries.length - 1]?.contentRect.width ??
          header.getBoundingClientRect().width;
        if (!delivered) {
          delivered = true;
          lastWidth = width;
          setFit((prev) => ({ ...prev, ready: true, minHidden: 0, dirty: true }));
          return;
        }
        if (width !== lastWidth) {
          lastWidth = width;
          markChanged();
        }
      });
      observer.observe(header);
    }

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(markChanged);
      // Content changes (alias, stale mark, note, role restart, usage) can
      // alter the row at the same width. Our own hiding only changes class
      // attributes (not observed), so it cannot feed back into this observer.
      mutationObserver.observe(row, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }

    let fonts: FontFaceSet | undefined;
    if (typeof document !== 'undefined' && document.fonts) {
      fonts = document.fonts;
      const onFonts = (): void => markChanged();
      fonts.addEventListener?.('loadingdone', onFonts);
      void fonts.ready.then(onFonts).catch(() => undefined);
      return () => {
        disposed = true;
        observer?.disconnect();
        mutationObserver?.disconnect();
        fonts?.removeEventListener?.('loadingdone', onFonts);
      };
    }

    return () => {
      disposed = true;
      observer?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [enabled, headerRef, rowRef]);

  // Measure after the DOM has the hidden set, before paint: hide one more
  // step while the row overflows; otherwise try to give one step back until
  // the hysteresis floor stops it.
  useLayoutEffect(() => {
    if (!enabled || !fit.ready || !fit.dirty) return;
    const row = rowRef.current;
    if (!row) return;
    const fits = row.scrollWidth <= row.clientWidth;
    if (!fits) {
      setFit((prev) => {
        if (prev.hidden < SPLIT_HEADER_HIDDEN_MAX) {
          const next = prev.hidden + 1;
          return {
            ...prev,
            hidden: next,
            minHidden: Math.max(prev.minHidden, next),
            dirty: true,
          };
        }
        return prev.dirty ? { ...prev, dirty: false } : prev;
      });
      return;
    }
    setFit((prev) => {
      if (prev.hidden > prev.minHidden) {
        return { ...prev, hidden: prev.hidden - 1, dirty: true };
      }
      return prev.dirty ? { ...prev, dirty: false } : prev;
    });
  }, [enabled, fit, rowRef]);

  const hiddenOperations = useMemo(
    () => (enabled ? hiddenSplitHeaderOperations(fit.hidden) : NO_HIDDEN_OPERATIONS),
    [enabled, fit.hidden],
  );

  return {
    hiddenOperations,
    hiddenCount: enabled ? fit.hidden : 0,
  };
}
