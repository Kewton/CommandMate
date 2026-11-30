/**
 * Reference implementation for the #4424 item 2 table
 * (`tests/unit/components/mem/SessionHandoffDialog-stale-onclose-4424.test.tsx`).
 *
 * Written from the invariants only, never read from the product:
 *
 *   - I1: when the close is decided, the `onClose` called is the one of the render the dialog is
 *     showing at that moment — the last *committed* props — not the one captured when the close
 *     began.
 *   - I1': the props of a render that is not committed (discarded, or not committed yet) are never
 *     the ones called.
 *   - I2: once another opening began (another token), nothing is closed and nothing is said.
 *   - I3: a rule that blocks the close keeps it open and says why; the rule is asked under the name
 *     of the path that decides (`cancel-answer` / `plain-stop-done`), as it is.
 *   - I4: a page registration that is no longer the current one (replaced by another page, or the
 *     host's inert pair `NO_CLOSE` with registration `null`) closes nothing after the await: the
 *     plain stop keeps its "stopped" on the opening.
 *   - Nothing starts under the host's inert pair: a press there sends nothing.
 *
 * It imports nothing (the guard `tests/unit/guards/table-oracle-independence.test.ts` keeps a
 * reference implementation from reaching a `src/` value; importing nothing is the shortest way).
 */

/** The two close decisions that happen after an await. */
export type StalePath = 'cancel-answer' | 'plain-stop-done';

/** What happened to the opening / its `onClose` while the answer was awaited. */
export type StaleHeld = 'none' | 'new-onclose' | 'new-opening' | 'reopened';

/** The page registration when the answer arrives. */
export type StaleRegistration = 'current' | 'replaced' | 'null';

/** What the close rule answers when the answer arrives. */
export type StaleRule = 'pass' | 'block';

/**
 * How the rerender that hands a new `onClose` relates to the answer: committed before it
 * (`commit`), in the same act as the answer — the continuation runs before the commit
 * (`same-act`), or rendered but never committed (a transition that suspends: `uncommitted`).
 */
export type StaleOrder = 'commit' | 'same-act' | 'uncommitted';

/** The props the close was begun with: the page's own, or the host's inert pair. */
export type StaleStart = 'orig' | 'inert';

/** The rule's "a decide is being sent or unknown" notice (ja), the block the table injects. */
export const BLOCK_NOTICE =
  '確定の送信中か、結果が分からない確定があります。「同じ内容で送り直す」か「送り直さずにやめる」を選んでから閉じてください。';

/** What one row observes. */
export interface StaleSeen {
  /** Calls of the `onClose` the close was begun with (the page's own). */
  old: number;
  /** Calls of the `onClose` a rerender handed. */
  next: number;
  /** Calls of the inert `NO_CLOSE`. */
  inert: number;
  /** The shown opening ended closed. */
  closed: boolean;
  /** The shown opening keeps the plain stop's "stopped". */
  plainStopped: boolean;
  /** The answer that ran: the injection's positive control. */
  answer: 'cancel' | 'stop' | 'none';
  /** The notice text shown, or `null`. */
  notice: string | null;
  /** The paths the close rule was asked under (its answer not `stale`). */
  asked: string[];
}

const NOTHING = { old: 0, next: 0, inert: 0, closed: false, notice: null, asked: [] as string[] };

export function staleOnCloseOracle(row: Record<string, unknown>): StaleSeen {
  const path = row.path as StalePath;
  const held = row.held as StaleHeld;
  const registration = row.registration as StaleRegistration;
  const rule = row.rule as StaleRule;
  const order = row.order as StaleOrder;
  const start = row.start as StaleStart;
  const plain = path === 'plain-stop-done';

  // The inert pair starts nothing: no answer, nothing closed.
  if (start === 'inert') return { ...NOTHING, plainStopped: false, answer: 'none' };
  const answer: StaleSeen['answer'] = plain ? 'stop' : 'cancel';
  // I2: another opening is shown; the one the close was for is not touched from here.
  if (held === 'new-opening' || held === 'reopened') return { ...NOTHING, plainStopped: false, answer };
  // I4: the registration lapsed; nothing closes, the plain stop keeps "stopped".
  if (registration !== 'current') return { ...NOTHING, plainStopped: plain, answer };
  // I3: the rule blocks; it stays, says why, and the plain stop keeps "stopped".
  if (rule === 'block') return { ...NOTHING, plainStopped: plain, answer, notice: BLOCK_NOTICE, asked: [path] };
  // I1 / I1': the committed props' onClose. A rerender's onClose is shown only once committed.
  const shown = held === 'new-onclose' && order === 'commit' ? 'next' : 'old';
  return {
    old: shown === 'old' ? 1 : 0,
    next: shown === 'next' ? 1 : 0,
    inert: 0,
    closed: true,
    plainStopped: false,
    answer,
    notice: null,
    asked: [path],
  };
}
