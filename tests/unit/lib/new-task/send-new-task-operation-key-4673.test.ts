/**
 * Issue #4673 T-E2 (design v2 §4, R3): the New task dialog's `sendNewTask` puts one `operationKey`
 * on its `/send` — a key of the agreed shape, a new one for each call, the caller's own when it
 * gives one (red before the fix). The Auto-Yes arming POST carries none (out of scope, negative
 * control: green before the fix).
 */

import { describe, expect, it, vi } from 'vitest';
import { sendNewTask, type SendNewTaskInput } from '@/lib/new-task/send-new-task';
import type { ApiRequestOptions } from '@/lib/api-client';
import { SENT_MESSAGE } from './new-task-fixtures';

const OPERATION_KEY = /^[A-Za-z0-9_-]{16,128}$/;
const JSON_HEADERS = { 'content-type': 'application/json' };

function input(extra: Partial<SendNewTaskInput> = {}): SendNewTaskInput {
  return { target: { worktreeId: 'wt', instanceId: 'codex-2' }, cliToolId: 'codex', content: 'go', autoYesDuration: null, ...extra };
}

function transport() {
  return vi.fn(async (url: string, _options?: ApiRequestOptions) =>
    url.endsWith('/auto-yes')
      ? new Response(JSON.stringify({ enabled: true, expiresAt: Date.now() + 60_000 }), { status: 200, headers: JSON_HEADERS })
      : new Response(JSON.stringify(SENT_MESSAGE), { status: 201, headers: JSON_HEADERS }));
}

const bodiesTo = (request: ReturnType<typeof transport>, suffix: string): Array<Record<string, unknown>> =>
  request.mock.calls
    .filter(([url]) => url.endsWith(suffix))
    .map(([, options]) => JSON.parse(String(options?.body)) as Record<string, unknown>);

describe('[#4673 T-E2] sendNewTask puts an operationKey on its /send', () => {
  it('the /send body carries a key of the agreed shape, beside the fields it had', async () => {
    const request = transport();
    expect(await sendNewTask(input(), request)).toMatchObject({ ok: true });

    const [body] = bodiesTo(request, '/send');
    expect(body.operationKey).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(body).toMatchObject({ content: 'go', cliToolId: 'codex', instanceId: 'codex-2' });
  });

  it('two calls carry two keys', async () => {
    const request = transport();
    await sendNewTask(input(), request);
    await sendNewTask(input(), request);

    const [first, second] = bodiesTo(request, '/send').map((body) => body.operationKey);
    expect(first).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(second).toEqual(expect.stringMatching(OPERATION_KEY));
    expect(second).not.toBe(first);
  });

  it('a key the caller gives is the one sent', async () => {
    const request = transport();
    const given = 'caller-given-key-4673';
    await sendNewTask({ ...input(), operationKey: given } as unknown as SendNewTaskInput, request);

    expect(bodiesTo(request, '/send')[0].operationKey).toBe(given);
  });

  it('(negative control) the Auto-Yes arming POST carries no key', async () => {
    const request = transport();
    await sendNewTask(input({ autoYesDuration: 3_600_000 as SendNewTaskInput['autoYesDuration'] }), request);

    const [arming] = bodiesTo(request, '/auto-yes');
    expect(arming).toBeDefined();
    expect(arming).not.toHaveProperty('operationKey');
  });
});
