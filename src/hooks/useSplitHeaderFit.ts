/**
 * Width fitting for a split's 30px title bar (Issue #4873).
 *
 * The title bar is a real container: its fixed contents (selector, the
 * Terminal/Chat toggle, model and usage chips, role status) and its optional
 * operations (role restart, note, End ×, search, maximize) share one row,
 * clipped by the header's `overflow-x-clip`. Fixed container thresholds gave
 * up controls by width alone and still overflowed when a user alias, a stale
 * role mark, a translation or a font changed the row's real needs.
 *
 * This hook measures the row itself instead. The mount measurement runs in a
 * layout effect (before the first paint), so the first frame is already the
 * decided shape; ResizeObserver and MutationObserver updates are committed
 * synchronously before the browser paints their frame as well.
 *
 * - Until a positive header width has been measured, every arbitrary
 *   operation stays hidden (display:none): a clipped control cannot be focused
 *   before the fit is known. A zero-width header (a pane hidden while another
 *   pane is maximized, Issue #4873 INV-H) is "not measured": the hook returns
 *   to that all-hidden state and measures again when the pane returns.
 * - Operations are given up in priority order —
 *
 *     role restart → note → End × → search → maximize
 *
 *   one at a time until the row fits. "Fits" includes INV-F' readable floors:
 *   any rendered descendant marked with `data-fit-min-width` (the same
 *   `FIT_MIN_WIDTH_ATTR` flow as useDesktopHeaderFit — the name, model, usage
 *   and note chips) must be at least that wide; shrinking such a chip below
 *   its readable floor counts as not fitting, so an arbitrary operation is
 *   hidden before the chip is squeezed below it.
 * - INV-F': all floor-bearing parts measure through the single
 *   `applyReadableFloor` function. It temporarily removes its own inline
 *   min-width (and whiteSpace / overflowWrap / title-bar line clamp) before
 *   reading `scrollWidth`, restores them, then writes the floor mark and
 *   min-width. A part's floor is always derived from its current whole
 *   content width, never from the value the hook itself wrote earlier.
 * - While narrowing (width decreased), the floor is not reopened and the next
 *   hidden count is computed in one DOM pass; only the final state is put in
 *   React state (one render, no failed reveal attempts). While widening, a
 *   reveal is attempted only beyond the failed width.
 * - INV-G: when an operation holding focus is about to be hidden, focus moves
 *   to the "…" menu trigger first, so keyboard users never lose focus.
 * - MutationObserver and font signals always re-run the decision (the load
 *   optimisations that skipped unchanged snapshots or batched panes were
 *   split out to #4892: measure load first, keep correctness here).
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
import { flushSync } from 'react-dom';
import { FIT_MIN_WIDTH_ATTR } from './useDesktopHeaderFit';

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
  /**
   * The shared name-floor constant (TerminalSplitPane's
   * BAR_SESSION_LABEL_MIN_WIDTH, #3631): the name, model and usage chips cap
   * their readable floor at min(each part's whole width, this value).
   */
  readableFloorPx?: number;
  /**
   * The selector's name label (Issue #3631 / #4873 INV-F'). It lives inside
   * the row in the title bar and in the action-bar portal for a lone split;
   * the same floor function stamps it in the title bar and clears its inline
   * floor in the action bar.
   */
  nameRef?: React.RefObject<HTMLElement | null>;
}

export interface SplitHeaderFit {
  hiddenOperations: ReadonlySet<SplitHeaderOperation>;
  hiddenCount: number;
}

interface FitState {
  /** True once a positive header width has been measured for this pane. */
  ready: boolean;
  /** Number of operations hidden (0..SPLIT_HEADER_HIDDEN_MAX). */
  hidden: number;
  /**
   * Hysteresis floor: the smallest hidden count proven necessary at this
   * width/content. Reveals never go below it until the width grows beyond the
   * failed width or the content changes.
   */
  minHidden: number;
  /** Last measured positive header width (0 while unmeasured/hidden pane). */
  width: number;
  /** Bumped by DOM/font content changes so the layout effect re-measures. */
  revision: number;
}

const INITIAL_STATE: FitState = {
  ready: false,
  hidden: SPLIT_HEADER_HIDDEN_MAX,
  minHidden: 0,
  width: 0,
  revision: 0,
};

/**
 * Production testid prefixes for each operation. The unit harness renders
 * synthetic elements carrying `data-op` instead, so both shapes are supported.
 */
const OPERATION_TESTID_PREFIXES: Record<SplitHeaderOperation, readonly string[]> = {
  roleRestart: ['split-role-restart-'],
  note: ['split-session-note-'],
  end: ['terminal-end-session-button-'],
  search: ['terminal-search-button-'],
  maximize: ['toggle-maximize-'],
};

/** Issue #4873 INV-F: the note chip keeps at least its icon + padding width (19). */
const NOTE_CHIP_MIN_WIDTH = 19;

/**
 * Issue #4873 INV-F': the one readable-floor writer and measurement function.
 * Every floor-bearing part (name, model, usage, note) goes through here; the
 * floor mark (`data-fit-min-width` / FIT_MIN_WIDTH_ATTR) and inline min-width
 * are written nowhere else. It removes its own inline min-width, whiteSpace,
 * overflowWrap and title-bar clamp only while reading `scrollWidth`, restores
 * them even if the read throws, then writes the floor derived from the
 * current whole content width. A null cap clears the inline floor for the
 * lone split's action bar (#3615), where React supplies the fixed mark.
 */
export function applyReadableFloor(el: HTMLElement, capPx: number | null): void {
  if (capPx === null || !Number.isFinite(capPx) || capPx <= 0) {
    el.style.removeProperty('min-width');
    return;
  }
  const savedMinWidth = el.style.getPropertyValue('min-width');
  const savedMinWidthPriority = el.style.getPropertyPriority('min-width');
  const savedWhiteSpace = el.style.getPropertyValue('white-space');
  const savedWhiteSpacePriority = el.style.getPropertyPriority('white-space');
  const savedOverflowWrap = el.style.getPropertyValue('overflow-wrap');
  const savedOverflowWrapPriority = el.style.getPropertyPriority('overflow-wrap');
  const savedDisplay = el.style.getPropertyValue('display');
  const savedDisplayPriority = el.style.getPropertyPriority('display');
  const savedLineClamp = el.style.getPropertyValue('-webkit-line-clamp');
  const savedLineClampPriority = el.style.getPropertyPriority('-webkit-line-clamp');
  const savedBoxOrient = el.style.getPropertyValue('-webkit-box-orient');
  const savedBoxOrientPriority = el.style.getPropertyPriority('-webkit-box-orient');
  const fitBox =
    savedDisplay === '-webkit-box' ||
    savedLineClamp !== '' ||
    savedBoxOrient !== '';
  let whole = 0;
  try {
    // Remove everything the hook (or the title-bar fit style) wrote before
    // measuring, so the floor comes from the current content's whole width.
    // Override each known declaration in place with its string name so the
    // declaration order stays intact.
    el.style.setProperty('min-width', '0px');
    el.style.setProperty('white-space', 'nowrap');
    el.style.setProperty('overflow-wrap', 'normal');
    if (fitBox) {
      el.style.setProperty('display', 'block');
      el.style.setProperty('-webkit-line-clamp', 'none');
      el.style.setProperty('-webkit-box-orient', 'horizontal');
    }
    whole = el.scrollWidth;
  } finally {
    // Restore each of the six names with its saved value and priority.
    // setProperty still records a style attribute mutation even when the
    // value is unchanged (this hook's own MO does not watch attributes).
    if (savedMinWidth === '') el.style.removeProperty('min-width');
    else el.style.setProperty('min-width', savedMinWidth, savedMinWidthPriority);
    if (savedWhiteSpace === '') el.style.removeProperty('white-space');
    else el.style.setProperty('white-space', savedWhiteSpace, savedWhiteSpacePriority);
    if (savedOverflowWrap === '') el.style.removeProperty('overflow-wrap');
    else el.style.setProperty('overflow-wrap', savedOverflowWrap, savedOverflowWrapPriority);
    if (savedDisplay === '') el.style.removeProperty('display');
    else el.style.setProperty('display', savedDisplay, savedDisplayPriority);
    if (savedLineClamp === '') el.style.removeProperty('-webkit-line-clamp');
    else el.style.setProperty('-webkit-line-clamp', savedLineClamp, savedLineClampPriority);
    if (savedBoxOrient === '') el.style.removeProperty('-webkit-box-orient');
    else el.style.setProperty('-webkit-box-orient', savedBoxOrient, savedBoxOrientPriority);
  }
  // Only an unlaid-out element (hidden operation / hidden maximized pane:
  // no client rects and no bounding box) keeps the readable cap. A visible
  // empty name has a client rect and stays 0, so #3631 never pads it to 48px.
  const hasClientRect =
    typeof el.getClientRects === 'function' && el.getClientRects().length > 0;
  const boundingWidth =
    typeof el.getBoundingClientRect === 'function'
      ? el.getBoundingClientRect().width
      : 0;
  const unlaidOut = whole <= 0 && !hasClientRect && boundingWidth <= 0;
  const measured = unlaidOut ? capPx : whole;
  const floor = Math.max(0, Math.min(measured, capPx));
  el.setAttribute(FIT_MIN_WIDTH_ATTR, String(floor));
  el.style.setProperty('min-width', `${floor}px`);
}

/**
 * Measure and stamp every floor-bearing part through applyReadableFloor.
 * The four calls are the name, model, usage and note parts (U4). The model,
 * usage and note chips are rendered by SplitSessionChips; this hook writes
 * the floor mark (`data-fit-min-width`) and inline min-width into those chip
 * elements (split-agent-model-*, split-agent-usage-*, split-session-note-*).
 */
function stampReadableFloors(
  row: HTMLElement | null,
  name: HTMLElement | null,
  readableFloorPx?: number,
): void {
  const nameEl =
    name ??
    row?.querySelector<HTMLElement>('[data-testid^="cli-selector-"] span.truncate') ??
    null;
  if (nameEl) {
    const nameCap = row && readableFloorPx && readableFloorPx > 0 ? readableFloorPx : null;
    applyReadableFloor(nameEl, nameCap);
  }
  if (!row) return;
  if (readableFloorPx && readableFloorPx > 0) {
    const model = row.querySelector<HTMLElement>('[data-testid^="split-agent-model-"]');
    if (model) applyReadableFloor(model, readableFloorPx);
    const usage = row.querySelector<HTMLElement>('[data-testid^="split-agent-usage-"]');
    if (usage) applyReadableFloor(usage, readableFloorPx);
  }
  const note = row.querySelector<HTMLElement>('[data-testid^="split-session-note-"]');
  if (note) applyReadableFloor(note, NOTE_CHIP_MIN_WIDTH);
}

function isRenderedInRow(el: HTMLElement, row: HTMLElement): boolean {
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (node === row) break;
  }
  return true;
}

/**
 * Whether the row fits: no horizontal overflow AND every rendered readable
 * floor (`data-fit-min-width`) is met.
 */
function rowFits(row: HTMLElement): boolean {
  if (row.scrollWidth > row.clientWidth) return false;
  const marked = row.querySelectorAll<HTMLElement>(`[${FIT_MIN_WIDTH_ATTR}]`);
  for (const el of Array.from(marked)) {
    const minWidth = Number(el.getAttribute(FIT_MIN_WIDTH_ATTR));
    if (!Number.isFinite(minWidth) || minWidth <= 0) continue;
    if (!isRenderedInRow(el, row)) continue;
    if (el.getBoundingClientRect().width + 0.5 < minWidth) return false;
  }
  return true;
}

/** The top-level flex item(s) for an operation inside the row. */
function operationTopElements(row: HTMLElement, operation: SplitHeaderOperation): HTMLElement[] {
  const tops = new Set<HTMLElement>();
  const raise = (el: HTMLElement): void => {
    let top: HTMLElement = el;
    while (top.parentElement && top.parentElement !== row) top = top.parentElement;
    if (top.parentElement === row) tops.add(top);
  };
  const synthetic = row.querySelectorAll<HTMLElement>(`[data-op="${operation}"]`);
  if (synthetic.length > 0) {
    synthetic.forEach((el) => {
      if (el.parentElement === row) tops.add(el);
      else raise(el);
    });
    return Array.from(tops);
  }
  for (const prefix of OPERATION_TESTID_PREFIXES[operation]) {
    row.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}"]`).forEach(raise);
  }
  return Array.from(tops);
}

function operationOfActiveElement(row: HTMLElement): SplitHeaderOperation | null {
  const active = document.activeElement as HTMLElement | null;
  if (!active || !row.contains(active)) return null;
  let node: HTMLElement | null = active;
  while (node && node !== row) {
    const dataOp = node.getAttribute('data-op');
    if (dataOp) {
      const found = SPLIT_HEADER_HIDE_ORDER.find((op) => op === dataOp);
      if (found) return found;
    }
    const testId = node.getAttribute('data-testid') ?? '';
    for (const op of SPLIT_HEADER_HIDE_ORDER) {
      if (OPERATION_TESTID_PREFIXES[op].some((prefix) => testId.startsWith(prefix))) {
        return op;
      }
    }
    node = node.parentElement;
  }
  return null;
}

/** INV-G: move focus to "…" before hiding the operation that currently has it. */
function moveFocusBeforeHiding(
  header: HTMLElement,
  row: HTMLElement,
  nextHidden: number,
): void {
  const op = operationOfActiveElement(row);
  if (!op) return;
  if (!hiddenSplitHeaderOperations(nextHidden).has(op)) return;
  const more = header.querySelector<HTMLElement>('[data-testid^="split-more-menu-"]');
  more?.focus();
}

/**
 * Compute the smallest hidden count >= startHidden that fits, hiding the next
 * operations directly in the DOM for the measurement and restoring their
 * inline styles before returning. Used when narrowing: one React state update
 * for the final result, with no intermediate reveal attempts.
 */
function computeHiddenByHiding(row: HTMLElement, startHidden: number): number {
  let hidden = startHidden;
  const restorations: Array<[HTMLElement, string]> = [];
  try {
    while (hidden < SPLIT_HEADER_HIDDEN_MAX && !rowFits(row)) {
      const op = SPLIT_HEADER_HIDE_ORDER[hidden];
      for (const top of operationTopElements(row, op)) {
        restorations.push([top, top.style.display]);
        top.style.display = 'none';
      }
      hidden += 1;
    }
  } finally {
    for (let i = restorations.length - 1; i >= 0; i--) {
      const [el, previous] = restorations[i];
      el.style.display = previous;
    }
  }
  return hidden;
}

export function useSplitHeaderFit({
  headerRef,
  rowRef,
  enabled,
  contentKey,
  readableFloorPx,
  nameRef,
}: UseSplitHeaderFitOptions): SplitHeaderFit {
  const [fit, setFit] = useState<FitState>(INITIAL_STATE);
  const fitRef = useRef(fit);
  fitRef.current = fit;
  const lastWidthRef = useRef(0);
  const failedWidthRef = useRef<number | null>(null);
  // Increasing the width can only show more operations, never need to hide
  // one; only initial measurement, narrowing and content changes may hide.
  const allowOverflowHideRef = useRef(true);
  const lastContentKey = useRef(contentKey);

  // The action bar has no title bar to fit; drop the measurement when a split
  // moves between the two shapes.
  useEffect(() => {
    if (enabled) return;
    lastWidthRef.current = 0;
    failedWidthRef.current = null;
    allowOverflowHideRef.current = true;
    setFit((prev) => (prev === INITIAL_STATE ? prev : INITIAL_STATE));
  }, [enabled]);

  // In the lone split's action bar the name keeps #3615's rule (no inline
  // floor); clear what the title-bar measurement may have written there.
  useLayoutEffect(() => {
    if (enabled) return;
    stampReadableFloors(null, nameRef?.current ?? null, undefined);
  }, [enabled, contentKey, nameRef]);

  // Content prop changes reopen the search for a smaller hidden count.
  useLayoutEffect(() => {
    if (lastContentKey.current === contentKey) return;
    lastContentKey.current = contentKey;
    if (!enabled) return;
    failedWidthRef.current = null;
    allowOverflowHideRef.current = true;
    setFit((prev) => {
      if (!prev.ready || prev.minHidden === 0) return prev;
      return { ...prev, minHidden: 0 };
    });
  }, [contentKey, enabled]);

  // Mount measurement and the step search run in layout effects before paint.
  useLayoutEffect(() => {
    if (!enabled) return;
    const header = headerRef.current;
    const row = rowRef.current;
    if (!header || !row) return;

    // Stamp all floors first: this also keeps #3631's name floor applied on
    // the very first commit even before a positive header width exists.
    stampReadableFloors(row, nameRef?.current ?? null, readableFloorPx);

    if (!fit.ready) {
      const rectWidth = header.getBoundingClientRect().width;
      if (rectWidth <= 0 || row.clientWidth <= 0) return;
      lastWidthRef.current = rectWidth;
      failedWidthRef.current = null;
      allowOverflowHideRef.current = true;
      setFit((prev) =>
        prev.ready
          ? prev
          : {
              ready: true,
              hidden: SPLIT_HEADER_HIDDEN_MAX,
              minHidden: 0,
              width: rectWidth,
              revision: prev.revision,
            },
      );
      return;
    }

    if (fit.width <= 0 || row.clientWidth <= 0) {
      lastWidthRef.current = 0;
      failedWidthRef.current = null;
      allowOverflowHideRef.current = true;
      setFit((prev) =>
        prev.ready || prev.hidden !== SPLIT_HEADER_HIDDEN_MAX ? INITIAL_STATE : prev,
      );
      return;
    }

    if (!rowFits(row)) {
      if (!allowOverflowHideRef.current) return;
      if (fit.hidden < SPLIT_HEADER_HIDDEN_MAX) {
        const next = fit.hidden + 1;
        moveFocusBeforeHiding(header, row, next);
        failedWidthRef.current = fit.width;
        setFit((prev) => {
          if (prev.hidden >= SPLIT_HEADER_HIDDEN_MAX) return prev;
          return {
            ...prev,
            hidden: next,
            minHidden: Math.max(prev.minHidden, next),
          };
        });
      }
      return;
    }

    if (fit.hidden > fit.minHidden) {
      if (failedWidthRef.current !== null && fit.width <= failedWidthRef.current) return;
      allowOverflowHideRef.current = true;
      setFit((prev) =>
        prev.hidden > prev.minHidden ? { ...prev, hidden: prev.hidden - 1 } : prev,
      );
    }
  }, [enabled, fit, contentKey, headerRef, rowRef, nameRef, readableFloorPx]);

  useEffect(() => {
    if (!enabled) return;
    const header = headerRef.current;
    const row = rowRef.current;
    if (!header || !row) return;

    let disposed = false;

    const applyObservedWidth = (width: number): void => {
      if (disposed) return;
      if (width <= 0 || row.clientWidth <= 0) {
        lastWidthRef.current = 0;
        failedWidthRef.current = null;
        allowOverflowHideRef.current = true;
        flushSync(() =>
          setFit((prev) =>
            prev.ready || prev.hidden !== SPLIT_HEADER_HIDDEN_MAX ? INITIAL_STATE : prev,
          ),
        );
        return;
      }
      const current = fitRef.current;
      if (!current.ready) {
        lastWidthRef.current = width;
        failedWidthRef.current = null;
        allowOverflowHideRef.current = false;
        flushSync(() =>
          setFit((prev) => {
            if (prev.ready) return prev;
            return {
              ready: true,
              hidden: SPLIT_HEADER_HIDDEN_MAX,
              minHidden: 0,
              width,
              revision: prev.revision,
            };
          }),
        );
        return;
      }
      const lastWidth = lastWidthRef.current;
      lastWidthRef.current = width;
      if (width < lastWidth - 0.5) {
        // Narrowing: keep the floor, compute the final hidden count in one DOM
        // pass, and commit a single state update (no reveal attempts).
        stampReadableFloors(row, nameRef?.current ?? null, readableFloorPx);
        allowOverflowHideRef.current = true;
        const target = computeHiddenByHiding(row, current.hidden);
        if (target > current.hidden) {
          moveFocusBeforeHiding(header, row, target);
          failedWidthRef.current = width;
        }
        flushSync(() =>
          setFit((prev) => {
            if (!prev.ready) return prev;
            const hidden = Math.max(prev.hidden, target);
            const minHidden = Math.max(prev.minHidden, hidden);
            if (
              prev.hidden === hidden &&
              prev.width === width &&
              prev.minHidden === minHidden
            ) {
              return prev;
            }
            return { ready: true, hidden, minHidden, width, revision: prev.revision };
          }),
        );
        return;
      }
      if (width > lastWidth + 0.5) {
        // Widening returns to r5's shape: beyond the last failed reveal it
        // tries one more operation; otherwise it keeps the floor and records
        // the width. Load optimisations are tracked in #4892.
        const canReveal = failedWidthRef.current === null || width > failedWidthRef.current;
        if (canReveal) failedWidthRef.current = null;
        allowOverflowHideRef.current = false;
        flushSync(() =>
          setFit((prev) => {
            if (!prev.ready) return prev;
            const minHidden = canReveal ? 0 : prev.minHidden;
            if (prev.width === width && prev.minHidden === minHidden) return prev;
            return { ...prev, width, minHidden };
          }),
        );
      }
    };

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver((entries?: ResizeObserverEntry[]) => {
        if (disposed) return;
        const width =
          entries?.[entries.length - 1]?.contentRect.width ??
          header.getBoundingClientRect().width;
        applyObservedWidth(width);
      });
      observer.observe(header);
    }

    const recheckContent = (): void => {
      if (disposed) return;
      const current = fitRef.current;
      if (!current.ready || current.width <= 0 || row.clientWidth <= 0) return;
      stampReadableFloors(row, nameRef?.current ?? null, readableFloorPx);
      failedWidthRef.current = null;
      allowOverflowHideRef.current = true;
      flushSync(() =>
        setFit((prev) =>
          prev.ready
            ? { ...prev, minHidden: 0, revision: prev.revision + 1 }
            : prev,
        ),
      );
    };

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(recheckContent);
      // Content changes (alias, stale mark, note, role restart, usage) can
      // alter the row at the same width. This observer watches childList,
      // subtree and characterData only: attribute- or class-only shrinking
      // is not seen here (known boundary). Our own hiding changes classes and
      // floor writes change style/attributes, so they do not feed back into
      // this observer; assigning style.cssText still records a style
      // attribute mutation even when the same text is restored.
      mutationObserver.observe(row, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }

    let fonts: FontFaceSet | undefined;
    let onFonts: (() => void) | undefined;
    if (typeof document !== 'undefined' && document.fonts) {
      fonts = document.fonts;
      onFonts = (): void => recheckContent();
      fonts.addEventListener?.('loadingdone', onFonts);
      void fonts.ready.then(onFonts).catch(() => undefined);
    }

    return () => {
      disposed = true;
      observer?.disconnect();
      mutationObserver?.disconnect();
      if (fonts && onFonts) fonts.removeEventListener?.('loadingdone', onFonts);
    };
  }, [enabled, headerRef, rowRef, nameRef, readableFloorPx]);

  const hiddenOperations = useMemo(
    () => (enabled ? hiddenSplitHeaderOperations(fit.hidden) : NO_HIDDEN_OPERATIONS),
    [enabled, fit.hidden],
  );

  return {
    hiddenOperations,
    hiddenCount: enabled ? fit.hidden : 0,
  };
}
