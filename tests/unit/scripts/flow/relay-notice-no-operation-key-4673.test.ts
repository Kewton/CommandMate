/**
 * Issue #4673 (design v2 §4, I1): the relay watch's notice to the PM (`scripts/flow/relay-io.mjs`
 * `sendNotice`) puts no `operationKey` on its `/send` — as the CLI's `send` (T-C1). Its requests
 * are the keyless ones the server answers as before; Node's fetch does not resend a POST (RCA §2-3),
 * and a notice not sent is sent again on the next tick as a new request, which a kept key would
 * stop.
 *
 * Negative control: green before the fix, and it stays green after it. The server is never called
 * (a fake `fetch`).
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { sendNotice } from '../../../../scripts/flow/relay-io.mjs';

const PM = { worktreeId: 'mycodebranchdesk', instanceId: 'claude' };
const ROLES = {
  success: true,
  instances: [
    { instanceId: 'claude', cliToolId: 'claude', application: { launched: { sessionGeneration: 'gen-1', injectionFingerprint: 'fp-1' } } },
  ],
};
const SENT = { id: 'm1', role: 'user', content: 'x' };

function fakeFetch(seen: Array<{ url: string; init: RequestInit }>) {
  return async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const body = url.endsWith('/instances/roles') ? ROLES : url.endsWith('/send') ? SENT : { error: 'nf' };
    return new Response(JSON.stringify(body), {
      status: url.endsWith('/send') ? 201 : 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

describe('[#4673 I1] the relay notice puts no operationKey on /send', () => {
  it('the notice\'s /send body has no operationKey (and is the body it was)', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const result = await sendNotice({ pm: PM, text: 'x' }, { fetch: fakeFetch(seen) as never, env: {} });

    expect(result).toEqual({ outcome: 'sent' });
    const posts = seen.filter((call) => call.init.method === 'POST' && call.url.endsWith('/send'));
    expect(posts).toHaveLength(1);
    const body = JSON.parse(String(posts[0].init.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('operationKey');
    expect(body).toEqual({ content: 'x', instanceId: 'claude', expectedRole: { injectionFingerprint: 'fp-1', sessionGeneration: 'gen-1' } });
  });
});
