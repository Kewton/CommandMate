/**
 * Issue #4673 (review a P3-2, disposition 3): a request that waited on the key's first one and ran
 * out of time leaves the first one's waiters at once. A first that never finishes (a hung send)
 * must not keep one closure for every resend of its key.
 *
 * Red with the waiter left in `entry.waiters` on its timeout (the code before the fix): both rows
 * count one waiter too many after a timeout. The second row also holds that only the waiter that ran
 * out leaves: the one still inside its wait is kept, and the first one's answer still reaches it.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  claimSendOperation,
  clearSendOperationKeys,
  sendOperationWaitLimitMs,
  sendOperationWaiterCountForTest,
} from '@/lib/session/send-operation-keys';

const SCOPE = { worktreeId: 'wt-4673-waiters', operationKey: 'op-4673-waiters-aaaaaaaa' };
const FINGERPRINT = 'fp-4673';

beforeEach(() => {
  clearSendOperationKeys();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  clearSendOperationKeys();
});

describe('[#4673 I5] a waiter whose wait ran out leaves the in-flight key', () => {
  it('past the wait limit the waiter is answered null and no longer counted; the first finishes with none left', async () => {
    const first = claimSendOperation(SCOPE, FINGERPRINT);
    expect(first.kind).toBe('first');

    const second = claimSendOperation(SCOPE, FINGERPRINT);
    if (second.kind !== 'wait') throw new Error(`expected a wait, got ${second.kind}`);
    expect(sendOperationWaiterCountForTest(SCOPE)).toBe(1);

    await vi.advanceTimersByTimeAsync(sendOperationWaitLimitMs() + 1);
    await expect(second.answer).resolves.toBeNull();
    expect(sendOperationWaiterCountForTest(SCOPE)).toBe(0);

    if (first.kind === 'first') first.finish({ status: 201, body: { id: 'm-1' } });
    expect(sendOperationWaiterCountForTest(SCOPE)).toBe(0);
  });

  it('only the waiter that ran out leaves: the one still inside its wait is kept and gets the first one\'s answer', async () => {
    const first = claimSendOperation(SCOPE, FINGERPRINT);
    const early = claimSendOperation(SCOPE, FINGERPRINT);
    await vi.advanceTimersByTimeAsync(1_000);
    const late = claimSendOperation(SCOPE, FINGERPRINT);
    if (early.kind !== 'wait' || late.kind !== 'wait') throw new Error('expected two waits');
    expect(sendOperationWaiterCountForTest(SCOPE)).toBe(2);

    // The early one runs out; the late one has 1 s left.
    await vi.advanceTimersByTimeAsync(sendOperationWaitLimitMs() - 1_000 + 1);
    await expect(early.answer).resolves.toBeNull();
    expect(sendOperationWaiterCountForTest(SCOPE)).toBe(1);

    if (first.kind === 'first') first.finish({ status: 201, body: { id: 'm-1' } });
    await expect(late.answer).resolves.toEqual({ status: 201, body: { id: 'm-1' } });
    expect(sendOperationWaiterCountForTest(SCOPE)).toBe(0);
  });
});
