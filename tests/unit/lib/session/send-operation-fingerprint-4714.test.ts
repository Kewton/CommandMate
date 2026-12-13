/**
 * Issue #4714 項目 1: the fingerprint of #4673's send operation keys told a number that is not finite
 * from `null` by nothing — `stableJson` ended in `JSON.stringify(value) ?? 'null'`, and
 * `JSON.stringify(Infinity)` is `"null"`. A body carrying `1e400` (`JSON.parse` gives Infinity) and the
 * same body with `null` were one fingerprint: the second request under the first one's key was answered
 * with the first one's answer (replayed) instead of 409 `SEND_OPERATION_KEY_CONFLICT` — it was not
 * delivered, and the sender was told it was.
 *
 * The table (defineTableTest; oracle `./send-operation-fingerprint-4714.oracle`): item (12, one atomic
 * item of the spec per row) × route (6), the route axis kept only on the claim rows (S9・S10) = 10 + 2×6
 * = 22 rows.
 *
 * The writers of the fingerprint under `src` (`sendOperationFingerprint(` / `routeOperationFingerprint(`):
 * `send-operation-keys.ts` (the fix), `send-operation-route.ts`, and the six routes
 * `src/app/api/worktrees/[id]/send/route.ts`, `src/app/api/worktrees/[id]/prompt-response/route.ts`,
 * `src/app/api/worktrees/[id]/respond/route.ts`, `src/app/api/worktrees/[id]/direct-input/route.ts`,
 * `src/app/api/worktrees/[id]/special-keys/route.ts`, `src/app/api/worktrees/[id]/interrupt/route.ts`
 * (each hands its body to `routeOperationFingerprint`; the claim rows take the route's name the same way).
 *
 * Red before the fix (11): S2, S3, S5, S6-object-value, S6-key-order (the digest: `null` where
 * `Infinity` is written), S10 × 6 routes. Green before the fix (11, negative controls, invariant
 * (1)・(2)・(5)): S1, S4, S7, S8, str-infinity-vs-number (the string was never `null`; its row holds
 * the fix to writing the number otherwise than the string), S9 × 6.
 *
 * @vitest-environment node
 */

import { randomUUID } from 'node:crypto';
import { afterEach } from 'vitest';
import { defineTableTest } from '@tests/helpers/table-test';
import {
  expectedFingerprintObservation,
  FIRST_ANSWER,
  ITEM_NAMES,
  ITEMS,
  ROUTES,
  type FingerprintObservation,
  type Item,
  type Route,
} from './send-operation-fingerprint-4714.oracle';
import {
  claimSendOperation,
  clearSendOperationKeys,
  sendOperationFingerprint,
} from '@/lib/session/send-operation-keys';
import { answerClaimedOperation, routeOperationFingerprint } from '@/lib/session/send-operation-route';
import type { SendOperationKey } from '@/types/send-operation-key';

const WT = 'wt-4714-fingerprint';

/** A key of the agreed shape (`/^[A-Za-z0-9_-]{16,128}$/`), new for every row. */
const newKey = (): SendOperationKey => `op-${randomUUID().replace(/-/g, '')}` as SendOperationKey;

afterEach(() => {
  clearSendOperationKeys();
});

async function run(row: Record<string, unknown>): Promise<FingerprintObservation> {
  const item = ITEMS[row.item as Item];
  if (!item.claim) {
    const a = sendOperationFingerprint(item.a());
    const b = sendOperationFingerprint(item.b());
    return { digest: a, same: a === b, second: null };
  }
  const route = row.route as Route;
  const fa = routeOperationFingerprint(route, item.a());
  const fb = routeOperationFingerprint(route, item.b());
  const scope = { worktreeId: WT, operationKey: newKey() };

  const first = claimSendOperation(scope, fa, { keepWhenNotSent: true });
  if (first.kind !== 'first') throw new Error(`the first claim was ${first.kind}`);
  first.finish({ status: FIRST_ANSWER.status, body: { ...FIRST_ANSWER.body } });

  const second = claimSendOperation(scope, fb, { keepWhenNotSent: true });
  if (second.kind === 'first' || second.kind === 'untracked') {
    throw new Error(`the second claim was ${second.kind}`);
  }
  const response = await answerClaimedOperation(second);
  const body = (await response.json()) as Record<string, unknown>;
  return {
    digest: null,
    same: fa === fb,
    second: {
      status: response.status,
      code: typeof body.code === 'string' ? body.code : null,
      sendOutcome: typeof body.sendOutcome === 'string' ? body.sendOutcome : null,
      replayed: typeof body.replayed === 'boolean' ? body.replayed : null,
    },
  };
}

defineTableTest<FingerprintObservation>({
  name: '[#4714 項目 1] the send operation fingerprint: a non-finite number is not null',
  axes: {
    item: { values: ITEM_NAMES, neutral: 'S1-finite' },
    route: {
      values: ROUTES,
      neutral: 'send',
      alike: ROUTES.filter((route) => route !== 'send').map((route) => ({
        value: route,
        reason: 'I4: every route answers the same key the same way (the route\'s name only separates routes)',
      })),
    },
  },
  exclude: [
    {
      when: (row) => !ITEMS[row.item as Item].claim && row.route !== 'send',
      reason: 'a fingerprint row (S1〜S8, str) goes through no route: one row, under the neutral route',
    },
  ],
  oracle: expectedFingerprintObservation,
  run,
});
