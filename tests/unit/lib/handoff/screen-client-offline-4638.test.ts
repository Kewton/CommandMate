/**
 * Issue #4638 R4 (review s14, disposition 3): the offline stop belongs to the text's send
 * (`sendText`) only. Every other hand-off API is read as before — offline, `decide` still calls
 * `fetch` (its rule (4): a status 0 is kept and sent again as it was).
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { handoffApi } from '@/lib/handoff/screen-client';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('[#4638 R4 review s14] the offline stop is the text send’s only', () => {
  it('decide still calls fetch while the device is offline (as before)', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await handoffApi.decide('wt-1', 'r1', { ifVersion: 1, decisions: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, status: 200, body: { ok: true } });
  });
});
