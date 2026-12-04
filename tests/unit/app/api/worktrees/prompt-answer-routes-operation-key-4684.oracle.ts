/**
 * The reference reading of "the same press, twice, on the two prompt-answer routes" (Issue #4684 PR2,
 * design `design-4684-pr2-s16.md` v2 §6-2, the human's decision Q9 12-02). Written from the design
 * alone and never from the product (G4: it imports nothing from `src/`).
 *
 * One row sends two requests of one shape (§6-1) to its route, the first one answered as `first` says,
 * the second one under `keyState`:
 *
 *   - `none`: neither carries a key. `new`: the second carries another key (a person's second press).
 *     `dup-expired`: the second carries the first one's key, more than 10 minutes after it settled.
 *     These three are a person's second answer: the key does not stop it, and it gets what a keyless
 *     second request (the row's twin) gets — whatever today's guards (`answered`, a gone decision, the
 *     screen's re-check) make of it. How many times it reaches the agent is not fixed here (Q9).
 *   - `dup-settled`, `dup-in-flight`: the second carries the first one's key (the network layer's
 *     resend). It is answered with the first one's answer, `replayed: true`, a 2xx as 200, and reaches
 *     nothing.
 *
 * The keys kept after the two: none for `none`, two for `new`, one otherwise (a key is kept even when
 * its first typed nothing: `keepWhenNotSent`, Q3).
 */

export type Shape =
  | 'pr:number'
  | 'pr:yes-no'
  | 'pr:free-text'
  | 'pr:default'
  | 'pr:checkbox'
  | 'pr:plan-review'
  | 'pr:structured'
  | 'rs:decision-approval'
  | 'rs:decision-question'
  | 'rs:sole-pending'
  | 'rs:message-id';

export type KeyState = 'none' | 'new' | 'dup-settled' | 'dup-in-flight' | 'dup-expired';
export type First = 'delivered' | 'refused';

export const SHAPES: readonly Shape[] = [
  'pr:number',
  'pr:yes-no',
  'pr:free-text',
  'pr:default',
  'pr:checkbox',
  'pr:plan-review',
  'pr:structured',
  'rs:decision-approval',
  'rs:decision-question',
  'rs:sole-pending',
  'rs:message-id',
];
export const KEY_STATES: readonly KeyState[] = ['none', 'new', 'dup-settled', 'dup-in-flight', 'dup-expired'];
export const FIRSTS: readonly First[] = ['delivered', 'refused'];

export interface PromptAnswerKeyRow {
  shape: Shape;
  keyState: KeyState;
  first: First;
}

export interface PromptAnswerKeyObservation {
  /** The first request reached the agent once. */
  firstDelivered: boolean;
  /** The second request got what the keyless twin's second got (deliveries, status, body without `replayed`). */
  secondAsTwin: boolean;
  /** The second request is the first one's answer, `replayed: true`, a 2xx as 200. */
  secondIsReplayOfFirst: boolean;
  /** The keys the memory holds after the two requests. */
  keysKept: number;
}

/** The oracle: from the row's axes alone. */
export function expectedPromptAnswerKeyObservation(row: Record<string, unknown>): PromptAnswerKeyObservation {
  const keyState = row.keyState as KeyState;
  const first = row.first as First;
  const resend = keyState === 'dup-settled' || keyState === 'dup-in-flight';
  return {
    firstDelivered: first === 'delivered',
    secondAsTwin: !resend,
    secondIsReplayOfFirst: resend,
    keysKept: keyState === 'none' ? 0 : keyState === 'new' ? 2 : 1,
  };
}
