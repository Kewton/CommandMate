/**
 * Reference implementation for the #4424 item 2 table
 * (`tests/unit/components/mem/SessionHandoffDialog-stale-onclose-4424.test.tsx`).
 *
 * Written from the invariants only, never read from the product:
 *
 *   - I1: when the close is decided (`closeBy` answers `closed`), the `onClose` called is the one
 *     of the opening the dialog is showing at that moment — the answer-time render — not the one
 *     captured when the close began.
 *   - I2: once another opening began (another token), nothing is closed.
 *   - I3: the close rule, the cancel and the stop are unchanged.
 *
 * It imports nothing (the guard `tests/unit/guards/table-oracle-independence.test.ts` keeps a
 * reference implementation from reaching a `src/` value; importing nothing is the shortest way).
 */

/** The two close decisions that happen after an await. */
export type StalePath = 'cancel-answer' | 'plain-stop-done';

/** What happened before the answer: which `onClose` is current when the close is decided. */
export type StaleHeld = 'none' | 'new-onclose' | 'no-close' | 'new-opening' | 'reopened';

/** The `onClose` the close was begun with: the original one, or the host's inert `NO_CLOSE`. */
export type StaleStart = 'orig' | 'inert';

/** What one row observes. */
export interface StaleSeen {
  /** Calls of the `onClose` first rendered as the close began. */
  old: number;
  /** Calls of the `onClose` a rerender handed. */
  next: number;
  /** Calls of the inert `NO_CLOSE` a rerender handed. */
  inert: number;
  /** The shown opening ended closed (the close was decided and it was the current one). */
  closed: boolean;
  /** The answer that ran: the injection's positive control. */
  answer: 'cancel' | 'stop' | 'none';
  /** A notice is shown. */
  notice: boolean;
}

/**
 * The independent answer. `path` says which answer ran; `held` says whether the opening the close
 * was started for is still the current one and which `onClose` is current when it is decided;
 * `start` says which `onClose` the close was begun with (matters only while nothing replaced it).
 */
export function staleOnCloseOracle(row: Record<string, unknown>): StaleSeen {
  const path = row.path as StalePath;
  const held = row.held as StaleHeld;
  const start = row.start as StaleStart;
  const answer: StaleSeen['answer'] = path === 'cancel-answer' ? 'cancel' : 'stop';
  // Another token: the close names an opening that is no longer shown, so nothing closes (I2).
  if (held === 'new-opening' || held === 'reopened') {
    return { old: 0, next: 0, inert: 0, closed: false, answer, notice: false };
  }
  // Same opening: the close is decided, and the one called is the onClose of the answer-time render
  // (I1). Held `none`: whatever the close began with (`start`). `new-onclose` / `no-close`: the
  // rerender's `onClose`, whatever was captured at the start.
  const current = held === 'none' ? start : held === 'new-onclose' ? 'next' : 'inert';
  const called = current === 'orig' ? 'old' : current;
  return {
    old: called === 'old' ? 1 : 0,
    next: called === 'next' ? 1 : 0,
    inert: called === 'inert' ? 1 : 0,
    closed: true,
    answer,
    notice: false,
  };
}
