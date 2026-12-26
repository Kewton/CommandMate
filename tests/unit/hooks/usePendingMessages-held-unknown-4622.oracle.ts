/**
 * Issue #4622 — the expectation of the table `usePendingMessages-held-unknown-4622.test.tsx`, written from the
 * contract (brief-4622 A1〜A4・B1〜B5), never read from the product: nothing here imports `src/`.
 *
 * Item 1 (A1〜A4). A row of text "hello" to the To X had a first attempt ending as `prev`; the person retries it
 * (confirmed, where the row asks for it) and the tile's gate holds that attempt (`held`) or lets it go; then the
 * first attempt's echo arrives (`echo`) or not; then the gate opens and the person presses the row's [retry].
 * A row ends by the operation keys of its sends — never by text, seat or time.
 *
 * - `prev = unknown` (or a row that was `unknown` and already held once: `held-unknown`): nobody knows whether
 *   the first attempt arrived. A held retry sent nothing (POST 0), so the row says "not sent" (`held`) but keeps
 *   what it was — `unknown`, with the first attempt's operation keys — and an echo carrying those keys still
 *   confirms it (A1・A2・A4). Confirmed, the row is gone: the [retry] after the gate opens sends nothing.
 * - `prev = sent`: the first attempt was answered 201, so its key can be on a server row. Its held retry is
 *   still `sending` + `held` (A2: not widened to `unknown`), and an echo carrying the first attempt's key
 *   confirms the row even while it is held: the [retry] after the gate opens sends nothing.
 * - `prev = failed | not_sent`: the first attempt has no row on the server, so its key is on none. A same-text
 *   row arriving while held is another send without keys and leaves the row; when not held, the retry is POSTed
 *   and its echo carrying the second attempt's key confirms it.
 * - Not held: the retry is POSTed and answered 201 (`sending`); an echo carrying one of the row's keys confirms it.
 *
 * POSTs count every call of the send that passed the gate (A3: a held attempt adds none).
 */

export type PrevOutcome = 'sent' | 'unknown' | 'not_sent' | 'failed' | 'held-unknown';

export interface HeldUnknownObservation {
  /** The row's `status` after the retried attempt settled (before any echo). */
  status: 'sending' | 'unknown' | 'error';
  /** What the bubble is drawn as (`optimisticState`). */
  display: 'sending' | 'unknown' | 'error' | 'held';
  gateHeld: boolean;
  /** POSTs once the retried attempt settled. */
  postsAtHold: number;
  /** The echo (if any) confirmed the row (it left `pending`). */
  reconciled: boolean;
  /** POSTs after the gate opened and the held row's [retry] was pressed; null for a row that was not held. */
  postsAfterRetry: number | null;
}

const UNKNOWN_FAMILY: ReadonlySet<PrevOutcome> = new Set<PrevOutcome>(['unknown', 'held-unknown']);

export interface HeldUnknownRow {
  prev: PrevOutcome;
  held: boolean;
  echo: boolean;
}

/** Takes a table row as the mouth hands it (`Record<string, unknown>`); its axes are {@link HeldUnknownRow}. */
export function heldUnknownOracle(table: Record<string, unknown>): HeldUnknownObservation {
  const row = table as unknown as HeldUnknownRow;
  const unknown = UNKNOWN_FAMILY.has(row.prev);
  if (!row.held) {
    return { status: 'sending', display: 'sending', gateHeld: false, postsAtHold: 2, reconciled: row.echo, postsAfterRetry: null };
  }
  const reconciled = row.echo && (unknown || row.prev === 'sent');
  return {
    status: unknown ? 'unknown' : 'sending',
    display: 'held',
    gateHeld: true,
    postsAtHold: 1,
    reconciled,
    postsAfterRetry: reconciled ? 1 : 2,
  };
}

/**
 * Item 2 (B1〜B5): the static count of `send-choke-point-static-4604.test.ts` over the real `src/` with one
 * mutant applied as a string (never to a file). Every mutant, and an empty scan, must be found (red).
 */
export type StaticMutant = 'none' | 'MS3' | 'MS4' | 'alias' | 'checkGate-order' | 'empty-scan';

export function staticMutantOracle(table: Record<string, unknown>): { found: boolean } {
  return { found: (table.mutant as StaticMutant) !== 'none' };
}

/**
 * The files under `src/` that match /isSendHeldByGate\(/ (the table contract's `writers`): the hook declares it
 * and its `dispatchSend` reads it — the one reader of a gate's "not sent" answer.
 */
export const HELD_BY_GATE_READERS: readonly string[] = ['usePendingMessages.ts'];
