/**
 * Issue #4673: the key of one send operation (`POST /api/worktrees/:id/send`'s optional
 * `operationKey`). A screen makes one for each call of the function that posts `/send` (one
 * press), so a request the browser's network layer resends with the same body carries the same
 * key, and the server types it once (`lib/session/send-operation-keys`). A resend after the
 * "did it arrive?" check calls the function again: a new key.
 *
 * Shared with #4466 (the CLI's key): the name, the type, the shape and the answer codes. Imports
 * nothing from `@/` so the CLI's build can read it (as `classify-send-answer.ts`).
 */

/** One send operation's key. */
export type SendOperationKey = string;

/** The shape of a key: the instance creation key's (#4132, `INSTANCE_CREATION_KEY_PATTERN`). */
export const SEND_OPERATION_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/** 409 (`sendOutcome: 'unknown'`): the first request of this key had not answered within the wait. */
export const SEND_OPERATION_IN_PROGRESS_CODE = 'SEND_OPERATION_IN_PROGRESS';

/** 409 (`sendOutcome: 'not_sent'`): this key was used for another body or another destination. */
export const SEND_OPERATION_KEY_CONFLICT_CODE = 'SEND_OPERATION_KEY_CONFLICT';

/** Whether a value is a key of the agreed shape. */
export function isSendOperationKey(value: unknown): value is SendOperationKey {
  return typeof value === 'string' && SEND_OPERATION_KEY_PATTERN.test(value);
}

/**
 * A new key: 16 random bytes as 32 hex characters. `crypto.randomUUID` is not used: it is
 * missing on plain-http LAN pages (the same reason as #4132's `newInstanceCreationKey`).
 */
export function newSendOperationKey(): SendOperationKey {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
