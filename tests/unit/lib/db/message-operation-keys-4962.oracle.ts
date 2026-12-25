/**
 * Oracle for the Issue #4962 table test of chat_messages.operation_keys reads.
 *
 * The expectation is written from the invariants alone (I4): every read mouth
 * returns the row's keys in the stored order, and a row with no keys has no
 * `operationKeys` field at all. This module imports nothing (no `src/` values
 * or types, no product constants or helpers); the key strings are written out
 * here as literals of the agreed shape (16-128 of A-Za-z0-9_-).
 */

/** How many operation keys the stored row carries. */
export type KeysState = 'none' | 'one' | 'two';

/** The key-count axis values, in order; the neutral value is 'none'. */
export const KEYS_STATES: readonly KeysState[] = ['none', 'one', 'two'];

/**
 * The read mouths of chat_messages that return a ChatMessage row.
 *
 * `rowid` is one row of the table for the two rowid readers together:
 * `getActiveMessageWithRowId` and `getMessagesAfterRowId`. The neutral value
 * is `getMessages`.
 * `findUserMessageByOperationKey` looks a row up by its key, so a row with no keys is not found by it; the test observes that as no field.
 */
export type Mouth =
  | 'getMessages'
  | 'getLastUserMessage'
  | 'findMessageByRequestId'
  | 'findUserMessageByOperationKey'
  | 'findUnkeyedUserMessages'
  | 'getLastMessage'
  | 'getMessagesByDateRange'
  | 'getMessageById'
  | 'markPendingPromptsAsAnswered'
  | 'rowid'
  | 'getLastUserMessageForInstance'
  | 'getLatestOpenPromptMessage';

/** The twelve read mouths, in order; the neutral value is 'getMessages'. */
export const MOUTHS: readonly Mouth[] = [
  'getMessages',
  'getLastUserMessage',
  'findMessageByRequestId',
  'findUserMessageByOperationKey',
  'findUnkeyedUserMessages',
  'getLastMessage',
  'getMessagesByDateRange',
  'getMessageById',
  'markPendingPromptsAsAnswered',
  'rowid',
  'getLastUserMessageForInstance',
  'getLatestOpenPromptMessage',
];

/** The first operation key, written as a literal of the agreed shape. */
export const KEY_1 = 'op4962-first-key-0001';

/** The second operation key, written as a literal of the agreed shape. */
export const KEY_2 = 'op4962-second-key-0002';

/** The keys stored on the row for a key-count axis value, in stored order. */
export function storedKeys(state: KeysState): string[] {
  switch (state) {
    case 'none':
      return [];
    case 'one':
      return [KEY_1];
    case 'two':
      return [KEY_1, KEY_2];
  }
}

/** What one read mouth answered for a row. */
export interface Observation {
  /** True when `'operationKeys' in row` — the field itself is present. */
  hasField: boolean;
  /** The field's value when present; null when the field is absent. */
  operationKeys: string[] | null;
}

/**
 * The expectation from the row's key-count axis alone: the stored keys in the
 * same order, and no `operationKeys` field at all when the row has no keys.
 * The mouth does not change the answer: every read mouth must give one and the
 * same observation (I4).
 */
export function expectedObservation(row: Record<string, unknown>): Observation {
  const keys = storedKeys(row.keys as KeysState);
  if (keys.length === 0) return { hasField: false, operationKeys: null };
  return { hasField: true, operationKeys: keys };
}
