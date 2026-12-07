/**
 * Issue #4673: the send operation keys `POST /api/worktrees/:id/send` has seen, so the same send
 * arriving twice is typed once.
 *
 * Chromium's network layer resends a POST whose pooled socket turned out dead, with the same
 * body: the server sees one press twice. A body carrying `operationKey`
 * (`types/send-operation-key`) is taken here, by `(worktreeId, operationKey)`, before anything
 * of the send runs — synchronously, right after the body is validated and its destination
 * resolved. A second request of the same key:
 *
 * - while the first is in flight, waits for it (up to {@link sendOperationWaitLimitMs}) and is
 *   answered with the first one's final answer, `not_sent` included; past the wait it is told
 *   `SEND_OPERATION_IN_PROGRESS` (unknown) by the route. It never runs the flow.
 * - once the first settled, is answered with the first one's answer (`replayed: true`; a 2xx
 *   as 200).
 * - with another fingerprint (another body, another resolved tool or instance), is refused
 *   (`SEND_OPERATION_KEY_CONFLICT`, not sent) and the key is left as it was.
 *
 * A first answer that proves nothing was typed (`classifySendAnswer`'s `not_sent`, the readers'
 * own table) frees the key once the waiters have it: the request after them is a new first.
 * Issue #4684: the key routes (`/direct-input`, `/special-keys`, `/interrupt`) claim with
 * `{ keepWhenNotSent: true }` and keep such a first too (the human's decision 11-30); `/send`
 * passes nothing and keeps the rule above.
 *
 * In memory on `globalThis`, as `send-attempt-state`: a settled key is kept
 * {@link SEND_OPERATION_SETTLED_TTL_MS} from when it settled, and at most
 * {@link SEND_OPERATION_KEYS_MAX} keys are kept (the oldest settled one goes first; an
 * in-flight one never does). With every slot in flight a new key goes on as a keyless request.
 * A restart forgets every key (a known limit; #4466 PR3 carries the key across it).
 */

import { getOrInitGlobal } from '@/lib/global-state';
import { createLogger } from '@/lib/logger';
import { getSendTimeoutMs } from '@/config/api-timeout-config';
import { classifySendAnswer } from '@/lib/send-outcome/classify-send-answer';
import { sendMessageDigest } from '@/lib/session/send-attempt-state';
import type { SendOperationKey } from '@/types/send-operation-key';

const logger = createLogger('send-operation-keys');

/** How long a settled key is kept, from when it settled (PM 11-29 Q5). */
export const SEND_OPERATION_SETTLED_TTL_MS = 10 * 60_000;

/** How many keys are kept at most, in flight and settled together (PM 11-29 Q5). */
export const SEND_OPERATION_KEYS_MAX = 1000;

/**
 * How long a second request waits for the first one in flight: the longest the first one can
 * take itself, the screen's own send deadline (`getSendTimeoutMs()`, the one place it is set).
 * Read at each wait, as the screen reads it at each send.
 */
export function sendOperationWaitLimitMs(): number {
  return getSendTimeoutMs();
}

/** A final answer as the route gave it: its status and JSON body. */
export interface SendOperationAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** What {@link claimSendOperation} found for a key. */
export type SendOperationClaim =
  /** No slot is free (every one in flight): go on as a request with no key. */
  | { kind: 'untracked' }
  /** This request is the key's first: it runs the flow and finishes the key with its final answer. */
  | { kind: 'first'; finish: (answer: SendOperationAnswer) => void }
  /** The key was used for another fingerprint: nothing is typed, the key is left as it was. */
  | { kind: 'conflict' }
  /** The key's first settled: its answer. */
  | { kind: 'replay'; answer: SendOperationAnswer }
  /** The key's first is in flight: its final answer, or null when the wait ran out. */
  | { kind: 'wait'; answer: Promise<SendOperationAnswer | null> };

interface InFlightEntry {
  state: 'in_flight';
  fingerprint: string;
  waiters: Array<(answer: SendOperationAnswer) => void>;
}

interface SettledEntry {
  state: 'settled';
  fingerprint: string;
  answer: SendOperationAnswer;
  settledAt: number;
}

type Entry = InFlightEntry | SettledEntry;

declare global {
  // eslint-disable-next-line no-var
  var __sendOperationKeys: Map<string, Entry> | undefined;
}

/** In insertion order; a key is moved to the end when it settles, so settled ones are oldest first. */
const entries = getOrInitGlobal('__sendOperationKeys', () => new Map<string, Entry>());

function scopeOf(worktreeId: string, operationKey: SendOperationKey): string {
  return `${worktreeId}\0${operationKey}`;
}

/**
 * JSON with every object's keys in order, so the same fields give the same text.
 *
 * Issue #4714: a number that is not finite (a body's `1e400` is Infinity once parsed) is written as JS
 * writes it — `Infinity`, `-Infinity`, text JSON never produces — and not as `JSON.stringify` writes it
 * (`null`), so it is never another value's fingerprint. Every other value's text is unchanged (the keys
 * already held by a running server still match their resends). `-0` stays `0`; NaN cannot come from JSON
 * and is left as it was.
 */
function stableJson(value: unknown): string {
  if (value === Infinity || value === -Infinity) return String(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const fields = Object.keys(record)
      .filter((name) => record[name] !== undefined)
      .sort()
      .map((name) => `${JSON.stringify(name)}:${stableJson(record[name])}`);
    return `{${fields.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * The fingerprint of a send: every field given (the validated body without `operationKey`, the
 * resolved tool and instance), by name, as a digest. No list of fields: a field the body gains is
 * in it by itself. The body itself is not kept.
 */
export function sendOperationFingerprint(fields: Record<string, unknown>): string {
  return sendMessageDigest(stableJson(fields));
}

function isExpired(entry: SettledEntry, now: number): boolean {
  return now - entry.settledAt > SEND_OPERATION_SETTLED_TTL_MS;
}

/** Drop the settled keys past their time (oldest first, so the first one still kept ends it). */
function pruneExpired(now: number): void {
  for (const [scope, entry] of entries) {
    if (entry.state !== 'settled') continue;
    if (!isExpired(entry, now)) return;
    entries.delete(scope);
  }
}

/** Make room for one more key: the oldest settled one goes. False when every one is in flight. */
function makeRoom(): boolean {
  if (entries.size < SEND_OPERATION_KEYS_MAX) return true;
  for (const [scope, entry] of entries) {
    if (entry.state === 'settled') {
      entries.delete(scope);
      return true;
    }
  }
  return false;
}

/** Whether the answer proves nothing was typed (the readers' table, `classifySendAnswer`). */
function provesNotSent(answer: SendOperationAnswer): boolean {
  const classified = classifySendAnswer({
    kind: 'response',
    status: answer.status,
    contentType: 'application/json',
    bodyText: JSON.stringify(answer.body),
  });
  return classified.fact === 'not_sent';
}

/**
 * Wait for the first one's answer. A waiter whose wait ran out leaves `entry.waiters` at once: a
 * first that never finishes (a hung send) must not keep one closure for every resend it gets.
 */
function waitFor(entry: InFlightEntry): Promise<SendOperationAnswer | null> {
  return new Promise((resolve) => {
    const waiter = (answer: SendOperationAnswer): void => {
      clearTimeout(timer);
      resolve(answer);
    };
    const timer = setTimeout(() => {
      const at = entry.waiters.indexOf(waiter);
      if (at !== -1) entry.waiters.splice(at, 1);
      resolve(null);
    }, sendOperationWaitLimitMs());
    entry.waiters.push(waiter);
  });
}

/** Issue #4684: how a first is finished. */
export interface ClaimSendOperationOptions {
  /** Keep the first one's answer even when it proves nothing was typed (the key routes). */
  keepWhenNotSent?: boolean;
}

/**
 * Take the key, or say what it already is. Synchronous — no `await` between the look and the
 * take, so two requests of one key at once see one first.
 */
export function claimSendOperation(
  scope: { worktreeId: string; operationKey: SendOperationKey },
  fingerprint: string,
  options: ClaimSendOperationOptions = {},
): SendOperationClaim {
  const now = Date.now();
  pruneExpired(now);
  const at = scopeOf(scope.worktreeId, scope.operationKey);
  const found = entries.get(at);
  if (found && !(found.state === 'settled' && isExpired(found, now))) {
    if (found.fingerprint !== fingerprint) return { kind: 'conflict' };
    if (found.state === 'settled') return { kind: 'replay', answer: found.answer };
    return { kind: 'wait', answer: waitFor(found) };
  }
  if (found) entries.delete(at);
  if (!makeRoom()) {
    logger.warn('send-operation-keys-full', { worktreeId: scope.worktreeId, max: SEND_OPERATION_KEYS_MAX });
    return { kind: 'untracked' };
  }
  const entry: InFlightEntry = { state: 'in_flight', fingerprint, waiters: [] };
  entries.set(at, entry);
  let finished = false;
  return {
    kind: 'first',
    finish: (answer) => {
      if (finished) return;
      finished = true;
      const waiters = entry.waiters.splice(0);
      if (entries.get(at) === entry) {
        entries.delete(at);
        if (options.keepWhenNotSent === true || !provesNotSent(answer)) {
          entries.set(at, { state: 'settled', fingerprint, answer, settledAt: Date.now() });
        }
      }
      for (const waiter of waiters) waiter(answer);
    },
  };
}

/** The answer a second request of the key is given: the first one's, `replayed`, a 2xx as 200. */
export function replayedSendAnswer(answer: SendOperationAnswer): SendOperationAnswer {
  const ok = answer.status >= 200 && answer.status < 300;
  return { status: ok ? 200 : answer.status, body: { ...answer.body, replayed: true } };
}

/** Tests only: how many requests are waiting on the key's first one (0 when it is not in flight). */
export function sendOperationWaiterCountForTest(scope: { worktreeId: string; operationKey: SendOperationKey }): number {
  const found = entries.get(scopeOf(scope.worktreeId, scope.operationKey));
  return found?.state === 'in_flight' ? found.waiters.length : 0;
}

/** Tests only: forget every key. */
export function clearSendOperationKeys(): void {
  entries.clear();
}
