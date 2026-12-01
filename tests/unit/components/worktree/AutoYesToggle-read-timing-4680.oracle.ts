/**
 * The reference reading of "a parent's re-read of an instance decides whether the
 * refusal survives a visit" (Issue #4680, P2-1).
 *
 * It is the closed reading of #4481's invariant (iii) and K8-I3, written from the
 * brief alone and never from the product (G4: it imports nothing from `src/`):
 *
 *   1. a refusal that answers R's enabling belongs to R, whichever instance is
 *      shown when it arrives — a success leaves no refusal;
 *   2. while R is shown, R's refusal is shown (and only then; a refusal is shown
 *      only for a target that is OFF);
 *   3. coming back to R after leaving it, R's refusal stays only if the parent
 *      read R after the refusal; a read that was already under way before the
 *      refusal, or one that lands between the request and its answer, is before
 *      it and drops the refusal (X1, X5). "After the refusal" is `after-answer`
 *      only;
 *   4. a read of O says nothing about R's refusal;
 *   5. R's switch is held (`disabled`) while the answer is still in flight, and
 *      only while R is the one shown: R's request holds R's switch, never O's.
 *
 * The answer is a symbol (`'R' | 'O' | null`), so the test can compare it with
 * the product's DOM without either naming a sentence (E8).
 */

export type Target = 'R' | 'O';
export type Answer = 'refusal' | 'success';
export type ReadAt = 'none' | 'before-request' | 'between' | 'after-answer';
export type Back = 'stay' | 'away-and-back';

export interface ReadTimingRow {
  answer: Answer;
  readAt: ReadAt;
  readOf: Target;
  shownAtAnswer: Target;
  back: Back;
}

/**
 * The refusal the last render shows: whose it is, none, or a refusal whose sentence names
 * neither instance (what the harness reports as its own miss).
 */
export type ShownRefusal = Target | null | string;

/**
 * The refusal visible in the last render of the row, from the axes alone.
 *
 * `back === 'stay'` leaves the answer's own display in place, so R's refusal is
 * shown only when R is the one displayed. `back === 'away-and-back'` leaves R,
 * visits O and returns: the refusal survives only a read of R that happened
 * after it (`readAt === 'after-answer' && readOf === 'R'`).
 */
export function shownRefusalOf(row: ReadTimingRow): ShownRefusal {
  if (row.answer !== 'refusal') return null;
  if (row.back === 'stay') return row.shownAtAnswer === 'R' ? 'R' : null;
  const readAfterRefusal = row.readAt === 'after-answer' && row.readOf === 'R';
  return readAfterRefusal ? 'R' : null;
}

/**
 * The refusal visible in the render right after the answer (before the return):
 * R's refusal when R is displayed then, and none while O is.
 */
export function shownAtAnswerOf(row: ReadTimingRow): ShownRefusal {
  return row.answer === 'refusal' && row.shownAtAnswer === 'R' ? 'R' : null;
}

/**
 * Whether the shown switch is held right before the answer lands: the request is
 * R's, so only a render showing R holds it (K8-I3: one target's request does not
 * hold another's switch).
 */
export function disabledBeforeAnswer(row: ReadTimingRow): boolean {
  return row.shownAtAnswer === 'R';
}

/** What one row of table A observes of the product. */
export interface Observed {
  /** The refusal shown by the last render. */
  shownRefusal: ShownRefusal;
  /** The refusal shown by the render right after the answer. */
  shownAtAnswer: ShownRefusal;
  /** The shown switch is held right before the answer lands. */
  disabledBeforeAnswer: boolean;
  /** The last shown switch's own state (the shown instance is OFF throughout). */
  disabled: boolean;
  checked: boolean;
}

/**
 * Table A's expectation for a row: the three readings above, and the switch's
 * own state, which stays OFF and released because the shown instance is never
 * armed (the request is R's, and its refusal leaves it OFF).
 */
export function expectedObservation(row: Record<string, unknown>): Observed {
  const r = row as unknown as ReadTimingRow;
  return {
    shownRefusal: shownRefusalOf(r),
    shownAtAnswer: shownAtAnswerOf(r),
    disabledBeforeAnswer: disabledBeforeAnswer(r),
    disabled: false,
    checked: false,
  };
}
