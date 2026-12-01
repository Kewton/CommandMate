/**
 * Issue #4684 PR1 (design v2 §2-1・E2, T-S5): the shared fingerprint `routeOperationFingerprint(route,
 * normalizedBody, target)` — `{ route, body: normalizedBody, target }` through #4673's
 * `sendOperationFingerprint`. The route's name is in it, so the same key on another route is a
 * conflict (T-K11 through the routes), and `/send` calls it with `'send'` and its trimmed body (the
 * route test's T-S5 rows).
 *
 * Red before the fix as a whole file: `@/lib/session/send-operation-route` does not exist yet (the
 * design's name, "案"). Its rows count as this file's `it`s.
 *
 * @vitest-environment node
 */

import { describe, expect, it } from 'vitest';
import { routeOperationFingerprint } from '@/lib/session/send-operation-route';
import { sendOperationFingerprint } from '@/lib/session/send-operation-keys';

const BODY = { cliToolId: 'claude', keys: ['Escape'] };
const TARGET = { cliToolId: 'claude', instanceId: 'claude' };

describe('[#4684 I4] T-S5: routeOperationFingerprint', () => {
  it('another route, the same body and target: another fingerprint', () => {
    const values = (['send', 'direct-input', 'special-keys', 'interrupt'] as const).map((route) =>
      routeOperationFingerprint(route, BODY, TARGET));

    expect(new Set(values).size).toBe(4);
  });

  it('the same route, body and target: the same fingerprint (field order does not count)', () => {
    expect(routeOperationFingerprint('special-keys', { keys: ['Escape'], cliToolId: 'claude' }, TARGET))
      .toBe(routeOperationFingerprint('special-keys', BODY, TARGET));
  });

  it('is #4673\'s sendOperationFingerprint of { route, body, target }', () => {
    expect(routeOperationFingerprint('special-keys', BODY, TARGET))
      .toBe(sendOperationFingerprint({ route: 'special-keys', body: BODY, target: TARGET }));
  });

  it('/interrupt has no target (E5): the body and the route only', () => {
    expect(routeOperationFingerprint('interrupt', { cliToolId: 'claude' }))
      .toBe(sendOperationFingerprint({ route: 'interrupt', body: { cliToolId: 'claude' } }));
    expect(routeOperationFingerprint('interrupt', { cliToolId: 'claude' }))
      .not.toBe(routeOperationFingerprint('interrupt', { cliToolId: 'claude', instanceId: 'claude-2' }));
  });
});
