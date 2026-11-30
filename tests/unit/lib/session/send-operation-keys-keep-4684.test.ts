/**
 * Issue #4684 PR1 (design v2 §2-1, T-S4): `claimSendOperation`'s optional third argument
 * `{ keepWhenNotSent: true }`. The key routes (`/direct-input`・`/special-keys`・`/interrupt`) keep
 * the key even when their first answer proves nothing was typed (the human's decision 11-30): the
 * resend of the same press is answered with that answer and never typed. `/send` passes no third
 * argument and keeps #4673's rule (a `not_sent` first frees the key).
 *
 * - Negative controls (green before the fix): no third argument → a `not_sent` first frees the key
 *   (#4673's rule, the one `send-operation-key-route-4673`'s T-R9 holds through the route); a 2xx
 *   first is kept either way.
 * - Red before the fix: `keepWhenNotSent: true` with a `not_sent` first → the next claim is a replay.
 *
 * The third argument is passed through a cast so the file type-checks before the argument exists;
 * at run time today's function ignores it, and the red rows read today's behaviour.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claimSendOperation,
  clearSendOperationKeys,
  type SendOperationAnswer,
  type SendOperationClaim,
} from '@/lib/session/send-operation-keys';
import { foreignSessionErrorBody } from '@/lib/cli-tools/session-ownership';

type Scope = Parameters<typeof claimSendOperation>[0];
/** `claimSendOperation` with the third argument the design adds (§2-1). */
const claim = claimSendOperation as unknown as (
  scope: Scope,
  fingerprint: string,
  options?: { keepWhenNotSent?: boolean },
) => SendOperationClaim;

const FINGERPRINT = 'fp-4684-keep';
let seq = 0;
const scope = (): Scope => {
  seq += 1;
  return { worktreeId: 'wt-4684-keep', operationKey: `op-4684-keep-${String(seq).padStart(8, '0')}` };
};

/** Answers that prove nothing was typed (`classifySendAnswer` → `not_sent`). */
const NOT_SENT_ANSWERS: Array<readonly [string, SendOperationAnswer]> = [
  ['a foreign session (409 session_owned_by_other_server)', {
    status: 409, body: foreignSessionErrorBody('mcbd-claude-wt-4684-keep', '/elsewhere') as unknown as Record<string, unknown>,
  }],
  ['the tool policy (409 TOOL_POLICY_DENIED, not_sent)', {
    status: 409, body: { error: 'refused', code: 'TOOL_POLICY_DENIED', sendOutcome: 'not_sent' },
  }],
];

const TYPED: SendOperationAnswer = { status: 200, body: { success: true } };

function finishFirst(found: SendOperationClaim, answer: SendOperationAnswer): void {
  if (found.kind !== 'first') throw new Error(`expected a first, got ${found.kind}`);
  found.finish(answer);
}

beforeEach(() => clearSendOperationKeys());
afterEach(() => clearSendOperationKeys());

describe('[#4684 I4] T-S4: with no third argument, a not_sent first frees the key (#4673, negative control)', () => {
  it.each(NOT_SENT_ANSWERS)('%s: the next claim of the key is a new first', (_name, answer) => {
    const at = scope();
    finishFirst(claim(at, FINGERPRINT), answer);

    expect(claim(at, FINGERPRINT).kind).toBe('first');
  });

  it('a 2xx first is kept: the next claim replays it', () => {
    const at = scope();
    finishFirst(claim(at, FINGERPRINT), TYPED);

    expect(claim(at, FINGERPRINT)).toEqual({ kind: 'replay', answer: TYPED });
  });
});

describe('[#4684 I2] T-S4: keepWhenNotSent: true keeps a not_sent first (human 11-30)', () => {
  it.each(NOT_SENT_ANSWERS)('%s: the next claim of the key replays that answer', (_name, answer) => {
    const at = scope();
    finishFirst(claim(at, FINGERPRINT, { keepWhenNotSent: true }), answer);

    expect(claim(at, FINGERPRINT, { keepWhenNotSent: true })).toEqual({ kind: 'replay', answer });
  });

  it('(control) a 2xx first is kept with it too', () => {
    const at = scope();
    finishFirst(claim(at, FINGERPRINT, { keepWhenNotSent: true }), TYPED);

    expect(claim(at, FINGERPRINT, { keepWhenNotSent: true })).toEqual({ kind: 'replay', answer: TYPED });
  });

  it('a waiter of a kept not_sent first gets its answer, and the claim after it replays (not a new first)', async () => {
    const at = scope();
    const [, answer] = NOT_SENT_ANSWERS[0];
    const first = claim(at, FINGERPRINT, { keepWhenNotSent: true });
    const waiter = claim(at, FINGERPRINT, { keepWhenNotSent: true });
    if (waiter.kind !== 'wait') throw new Error(`expected a wait, got ${waiter.kind}`);

    finishFirst(first, answer);

    await expect(waiter.answer).resolves.toEqual(answer);
    expect(claim(at, FINGERPRINT, { keepWhenNotSent: true })).toEqual({ kind: 'replay', answer });
  });
});
