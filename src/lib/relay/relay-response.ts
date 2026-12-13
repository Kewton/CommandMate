/**
 * A relay as the HTTP API answers it (Issue #4538).
 *
 * `SessionRelay.requesterTool` is the delivery's own record (the requester's tool
 * as its roster row named it at the open) and is read by the pump only. The
 * relay routes answer the relay without it, so their answer keeps the keys it
 * always had: every route that returns a relay passes it through
 * {@link toRelayResponse}.
 */

import type { SessionRelay } from './types';

/** A relay as the relay routes answer it: every key but `requesterTool`. */
export type RelayResponse = Omit<SessionRelay, 'requesterTool'>;

/**
 * A shallow copy of `relay` without `requesterTool`. Every other key, its value
 * and its order are the relay's own (`lastDeliveryBlock` included, when attached).
 */
export function toRelayResponse(relay: SessionRelay): RelayResponse {
  const response: Partial<SessionRelay> = { ...relay };
  delete response.requesterTool;
  return response as RelayResponse;
}

/** {@link toRelayResponse} over a list. */
export function toRelayResponses(relays: readonly SessionRelay[]): RelayResponse[] {
  return relays.map(toRelayResponse);
}
