/**
 * Terminal search open event (Issue #47, Issue #4910).
 *
 * `terminal-search-open` is raised from a PC split's header and from the
 * phone's more-actions sheet. Only the PC header has a split to name, so it
 * carries `detail: { splitIndex }`; a caller with no split (the phone) raises
 * the event without detail and every mounted display answers, as before.
 */

/** Window event that asks a terminal display to open its search bar. */
export const TERMINAL_SEARCH_OPEN_EVENT = 'terminal-search-open';

/** Detail carried by a `terminal-search-open` event. */
export interface TerminalSearchOpenDetail {
  /** The split that should open, when the event names one. */
  splitIndex?: number;
}

/**
 * The split index an event addresses, or `undefined` when it addresses none.
 *
 * `detail` crosses the window event boundary untrusted: anything other than a
 * finite number (including `0`, which is a valid split) is read as no target.
 */
export function readTerminalSearchTarget(event: Event): number | undefined {
  const detail = event instanceof CustomEvent ? (event.detail as unknown) : undefined;
  if (typeof detail !== 'object' || detail === null) return undefined;
  const target = (detail as TerminalSearchOpenDetail).splitIndex;
  return typeof target === 'number' && Number.isFinite(target) ? target : undefined;
}

/**
 * Whether a display belonging to `splitIndex` answers this event.
 *
 * - No target in the event: open (the phone sheet and pre-#4910 events).
 * - Target in the event: only the display with the same `splitIndex` opens.
 *   A display with no `splitIndex` never answers a targeted event.
 */
export function shouldOpenTerminalSearchForSplit(
  event: Event,
  splitIndex?: number,
): boolean {
  const target = readTerminalSearchTarget(event);
  if (target === undefined) return true;
  return splitIndex !== undefined && splitIndex === target;
}

/** Ask one split's terminal display to open its search bar. */
export function dispatchTerminalSearchOpen(splitIndex: number): void {
  window.dispatchEvent(
    new CustomEvent<TerminalSearchOpenDetail>(TERMINAL_SEARCH_OPEN_EVENT, {
      detail: { splitIndex },
    }),
  );
}
