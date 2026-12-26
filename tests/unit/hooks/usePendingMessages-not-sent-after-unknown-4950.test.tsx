/**
 * Issue #4950 — a row whose outcome is unknown, sent again (confirmed) and refused before its body.
 *
 * The second answer says `not_sent`: nothing of THAT attempt went out. It says nothing of the first,
 * which may be in the agent's session. The row used to become `error`, whose [retry] asks nothing, so
 * one press sent the text a second time. Seven tools worded such a refusal `… prompt not ready` and
 * did this before #4950; #4950 made more refusals answer `not_sent` (claude's and opencode-v2's
 * composer wait, a session gone, a relaunch that failed …). Now the row goes back to `unknown`: its
 * first attempt stays in reconciliation, and it is sent again only with a confirmation.
 *
 * Control: a send refused on its only attempt still fails with a [retry] that sends it.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  isSendOutcomeUnknown,
  SEND_HELD_BY_GATE,
  usePendingMessages,
  type OptimisticSendOptions,
  type PendingConnectivity,
} from '@/hooks/usePendingMessages';
import { readSendRoleRefusal } from '@/components/worktree/role-refusal-notice';
import { readSendTargetChanged } from '@/components/worktree/send-refusal-notice';
import { ApiError } from '@/lib/api-client';
import type { ChatMessage } from '@/types/models';

const TEXT = 'hello';
const ONLINE: PendingConnectivity = { offline: false, reachable: true };
const OFFLINE: PendingConnectivity = { offline: true, reachable: false };
const wait = (ms = 10) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

/** The answers of `POST /send`, as `fetchApi` turns them into errors. */
const answered = (status: number, error: string, more: Record<string, unknown> = {}) => new ApiError(error, status, { error, ...more });
const unknown = () => answered(500, 'submit could not be confirmed', { sendOutcome: 'unknown' });
const lost = () => new ApiError('Failed to fetch', 0, undefined, 'network');
const notSent = (error: string) => answered(500, error, { sendOutcome: 'not_sent' });
const created = () => ({ id: 's1' });

const echo = (id: string, operationKeys?: string[]): ChatMessage => ({
  id, worktreeId: 'w1', role: 'user', content: TEXT, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false,
  ...(operationKeys === undefined ? {} : { operationKeys }),
});

/** The keys a send call carried in its options: `[operationKey]` when it is a string, else undefined. */
function sentKeys(sendFn: { mock: { calls: ReadonlyArray<readonly unknown[]> } }, call: number): string[] | undefined {
  const options = sendFn.mock.calls[call]?.[1];
  const key =
    typeof options === 'object' && options !== null && 'operationKey' in options
      ? options.operationKey
      : undefined;
  return typeof key === 'string' ? [key] : undefined;
}

/** The hook wired as the production surfaces wire it; each POST takes the next of `answers`. */
function open(tool: OptimisticSendOptions['cliToolId'], answers: unknown[], initial: PendingConnectivity = ONLINE) {
  const sendFn = vi.fn(async () => {
    const answer = answers.shift() ?? created();
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const hook = renderHook(
    ({ serverMessages, connectivity }: { serverMessages: ChatMessage[]; connectivity: PendingConnectivity }) =>
      usePendingMessages({
        worktreeId: 'w1',
        serverMessages,
        sendFn,
        connectivity,
        resendGraceMs: 5,
        timeoutMs: 60_000,
        isOutcomeUnknown: isSendOutcomeUnknown,
        holdInFlightOnTimeout: true,
        readRoleRefusal: readSendRoleRefusal,
        readTargetChanged: readSendTargetChanged,
      }),
    { initialProps: { serverMessages: [] as ChatMessage[], connectivity: initial } },
  );
  const row = () => hook.result.current.pending[0];
  return {
    sendFn,
    rerender: hook.rerender,
    row,
    shown: () => hook.result.current.messages.map((m) => m.optimisticState),
    discard: () => hook.result.current.discard(row().tempId),
    send: async () => {
      act(() => hook.result.current.sendOptimistic(TEXT, { cliToolId: tool, instanceId: tool }));
      await wait();
    },
    retry: async (confirmedResend: boolean) => {
      act(() => hook.result.current.retry(row().tempId, confirmedResend ? { confirmedResend } : undefined));
      await wait();
    },
  };
}

type Refusal = readonly [name: string, tool: OptimisticSendOptions['cliToolId'], error: () => ApiError];

const REFUSALS: readonly Refusal[] = [
  // `not_sent` before #4950 too: one row for each of the seven tools.
  ['codex', 'codex', () => notSent('Codex prompt not ready: timed out waiting for the input prompt before sending')],
  ['command-code', 'command-code', () => notSent('Command Code prompt not ready: timed out waiting for the composer before sending')],
  ['gemini', 'gemini', () => notSent('Gemini prompt not ready: timed out waiting for the input prompt before sending')],
  ['vibe-local', 'vibe-local', () => notSent('Vibe Local prompt not ready: timed out waiting for the input prompt before sending')],
  ['opencode', 'opencode', () => notSent('OpenCode prompt not ready: timed out waiting for the input prompt before sending')],
  ['copilot', 'copilot', () => notSent('copilot prompt not ready within 15000ms')],
  ['antigravity', 'antigravity', () => notSent('Antigravity prompt not ready: timed out waiting for the input prompt before sending')],
  // `not_sent` since #4950.
  ['claude, composer never shown', 'claude', () => notSent('Prompt detection timeout (10000ms)')],
  ['opencode-v2, composer never shown', 'opencode-v2', () => notSent('composer not ready: timed out waiting for it before sending')],
  ['opencode-v2, picker open', 'opencode-v2', () => notSent('composer not available: a picker is open')],
  ['claude, session gone', 'claude', () => notSent("can't find session")],
  ['claude, relaunch failed', 'claude', () => notSent('Failed to start Claude session')],
  ['claude, clear failed', 'claude', () => notSent('Command failed: tmux send-keys C-u')],
  // Refusals with a road of their own in the hook.
  ['prompt waiting (409)', 'claude', () => answered(409, 'prompt waiting', { sendOutcome: 'not_sent' })],
  ['role refused (409)', 'claude', () => answered(409, 'refused', { code: 'ROLE_LAUNCH_REFUSED', roleRefusal: 'not-applied', sendOutcome: 'not_sent' })],
  ['target changed (409)', 'claude', () => answered(409, 'target changed', { code: 'SEND_TARGET_CHANGED', reason: 'target-gone', sendOutcome: 'not_sent' })],
];

afterEach(() => cleanup());

describe('[#4950] a send refused before its body, by what its row was', () => {
  it.each(REFUSALS)('unknown, then refused: unknown again, sent only when confirmed — %s', async (_name, tool, error) => {
    const at = open(tool, [unknown(), error()]);
    await at.send();
    expect(at.shown()).toEqual(['unknown']);
    const { timestamp } = at.row();
    await at.retry(true);
    expect(at.sendFn).toHaveBeenCalledTimes(2);

    expect(at.shown()).toEqual(['unknown']);
    expect(at.row()).toMatchObject({ status: 'unknown', queued: false, timestamp });
    await at.retry(false);
    expect(at.sendFn).toHaveBeenCalledTimes(2);
    await at.retry(true);
    expect(at.sendFn).toHaveBeenCalledTimes(3);
  });

  it.each(REFUSALS)('refused on its only attempt: failed, and [retry] sends it — %s', async (_name, tool, error) => {
    const at = open(tool, [error()]);
    await at.send();
    expect(at.shown()).toEqual(['error']);
    await at.retry(false);
    expect(at.sendFn).toHaveBeenCalledTimes(2);
    expect(at.shown()).toEqual(['sending']);
  });
});

describe('[#4950] the unknown attempt is not forgotten', () => {
  const refused = () => notSent('Codex prompt not ready: timed out');

  it('its echo, arriving after the refusal, confirms the row', async () => {
    const at = open('codex', [lost(), refused()]);
    await at.send();
    await at.retry(true);
    at.rerender({ serverMessages: [echo('late', sentKeys(at.sendFn, 0))], connectivity: ONLINE });
    await wait();
    expect(at.row()).toBeUndefined();
    expect(at.sendFn).toHaveBeenCalledTimes(2);
  });

  it('refused time after time: unknown each time', async () => {
    const at = open('codex', [unknown(), refused(), refused(), refused()]);
    await at.send();
    for (const posts of [2, 3, 4]) {
      await at.retry(true);
      expect(at.sendFn).toHaveBeenCalledTimes(posts);
      expect(at.shown()).toEqual(['unknown']);
    }
  });

  it('failed first, unknown second, refused third: unknown', async () => {
    const at = open('codex', [refused(), unknown(), refused()]);
    await at.send();
    await at.retry(false);
    await at.retry(true);
    expect(at.sendFn).toHaveBeenCalledTimes(3);
    expect(at.shown()).toEqual(['unknown']);
  });

  it('held by the gate, then refused: unknown, and the next one asks again', async () => {
    const at = open('codex', [unknown(), SEND_HELD_BY_GATE, refused()]);
    await at.send();
    await at.retry(true);
    expect(at.shown()).toEqual(['held']);
    await at.retry(false);
    expect(at.shown()).toEqual(['unknown']);
    await at.retry(false);
    expect(at.sendFn).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['refused by the server', refused],
    ['never left', () => new ApiError('No network connection', 0, undefined, 'offline')],
  ] as const)('offline, %s: not parked, so the recovery does not send it', async (_name, error) => {
    const at = open('codex', [unknown(), error()], OFFLINE);
    await at.send();
    await at.retry(true);
    expect(at.shown()).toEqual(['unknown']);
    expect(at.row().queued).toBe(false);
    at.rerender({ serverMessages: [], connectivity: ONLINE });
    await wait(40);
    expect(at.sendFn).toHaveBeenCalledTimes(2);
  });

  it('discarded: its text does not go back to the composer', async () => {
    const at = open('codex', [unknown(), refused()]);
    await at.send();
    await at.retry(true);
    let returned: string | undefined = 'unset';
    act(() => { returned = at.discard(); });
    expect(returned).toBeUndefined();
  });

  it('delivered on the confirmed resend: on its way as before, then confirmed by its echo', async () => {
    const at = open('codex', [unknown(), created()]);
    await at.send();
    await at.retry(true);
    expect(at.shown()).toEqual(['sending']);
    at.rerender({ serverMessages: [echo('s1')], connectivity: ONLINE });
    await wait();
    expect(at.row()).toBeUndefined();
  });
});
