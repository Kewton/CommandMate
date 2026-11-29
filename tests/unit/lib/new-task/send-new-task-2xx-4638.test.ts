/**
 * Issue #4638 R3 (K1-I1・K1-I2, review b of 64b52f026): the two edges of the dialog's 2xx reading
 * that the row tables do not pin.
 *
 * - A 2xx whose body is cut off while it is read (`text()` rejects with the browser's TypeError, not
 *   the client's ApiError) is the CLI's U3: `unknown`. Without the catch in `readSuccessAnswer` the
 *   TypeError reaches `sendTransportFailure` and reads as `failed`, and the dialog would send the same
 *   text again on a plain press (mutation M10: red).
 * - A 200 that arrived through a redirect is not the route's, whatever its body says: a ChatMessage
 *   JSON on it is still `unknown` with status 0 (the redirect branch). Sending a redirected 2xx to the
 *   classifier would read it S1 sent (mutation M7: red).
 *
 * Every case counts the POSTs to `/send`: a reading never sends anything.
 */

import { describe, it, expect, vi } from 'vitest';
import { interpretSendResponse, sendNewTask, type SendNewTaskInput } from '@/lib/new-task/send-new-task';
import type { ApiRequestOptions } from '@/lib/api-client';
import { SENT_MESSAGE } from './new-task-fixtures';

const JSON_HEADERS = { 'content-type': 'application/json' };

function input(): SendNewTaskInput {
  return { target: { worktreeId: 'wt', instanceId: 'codex-2' }, cliToolId: 'codex', content: 'go', autoYesDuration: null };
}

function transport(send: () => Response) {
  return vi.fn(async (_url: string, _options?: ApiRequestOptions) => send());
}

const sendPosts = (request: ReturnType<typeof transport>) =>
  request.mock.calls.filter(([url]) => url.endsWith('/send')).length;

/** A real 201 JSON whose body stream errors while it is read (a connection cut mid-body). */
function cutOffBody(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"id":"m1","ro'));
    },
    pull(controller) {
      controller.error(new TypeError('network error'));
    },
  });
  return new Response(body, { status: 201, headers: JSON_HEADERS });
}

/** A real 200 carrying a ChatMessage JSON, that arrived through a redirect. */
function redirectedChatMessage(): Response {
  const response = new Response(JSON.stringify(SENT_MESSAGE), { status: 200, headers: JSON_HEADERS });
  Object.defineProperty(response, 'redirected', { value: true });
  Object.defineProperty(response, 'url', { value: 'http://localhost/login?redirect=%2F' });
  return response;
}

describe('[#4638 R3] a 2xx cut off while its body is read is unknown (U3)', () => {
  it('the body read rejects with a TypeError: unknown, not failed, after one POST', async () => {
    await expect(cutOffBody().text()).rejects.toBeInstanceOf(TypeError);
    const request = transport(cutOffBody);
    expect(await sendNewTask(input(), request)).toMatchObject({ ok: false, kind: 'unknown' });
    expect(sendPosts(request)).toBe(1);
  });

  it('the same through interpretSendResponse: unknown', async () => {
    expect(await interpretSendResponse(cutOffBody(), { modelRequested: false })).toMatchObject({ ok: false, kind: 'unknown' });
  });
});

describe('[#4638 R3] a redirected 200 is not the route, whatever its body', () => {
  it('a redirected 200 with a ChatMessage JSON is unknown with status 0', async () => {
    expect(await interpretSendResponse(redirectedChatMessage(), { modelRequested: false })).toMatchObject({
      ok: false,
      kind: 'unknown',
      status: 0,
    });
    const request = transport(redirectedChatMessage);
    expect(await sendNewTask(input(), request)).toMatchObject({ ok: false, kind: 'unknown', status: 0 });
    expect(sendPosts(request)).toBe(1);
  });

  it('(negative control) the same 200 ChatMessage, not redirected, is sent', async () => {
    const response = new Response(JSON.stringify(SENT_MESSAGE), { status: 200, headers: JSON_HEADERS });
    expect(await interpretSendResponse(response, { modelRequested: false })).toEqual({ ok: true });
  });
});
