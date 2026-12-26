/**
 * Issue #4638 S15 (design-4638-term-s15.md v2 §3-2 (a), §5-2 T13・T14・R-g): the optimistic layer tells
 * its caller two facts, so the terminal pane can keep "did it arrive?" outside the mount:
 *
 * - `onOutcomeUnknown(content, options)`: the answer of the row's latest attempt says nobody knows
 *   whether it arrived (`isOutcomeUnknown`). Once per answer, outside `setPending`'s updater (P2-1: React
 *   StrictMode runs an updater twice). Never for the clock's unknown (a 201 whose echo did not come in two
 *   windows, Q5 reversed: the answer's fact is `sent`), never for a not-sent answer, never for an older
 *   attempt's late answer (T13).
 * - `onDelivered(content, options, { liveSame })`: the text arrived — the send resolved (S1・S2), or the
 *   echo took a `sending` / `unknown` row. `liveSame`: another row of the same `{content, target}` is still
 *   live (`sending` / `unknown` / `queued`), so the entry must not be let go yet (P3-2, T14 (ii)).
 *
 * The two options are new: passed through a cast (`tsc` stays clean); before the fix they are never
 * called — red per `it`. Negative controls (green before and after): not-sent answers, the offline park,
 * and the clock's unknown call neither.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  DEFAULT_PENDING_TIMEOUT_MS,
  isSendOutcomeUnknown,
  usePendingMessages,
  type OptimisticSendOptions,
  type PendingConnectivity,
  type SendFn,
  type UsePendingMessagesOptions,
} from '@/hooks/usePendingMessages';
import { ApiError } from '@/lib/api-client';
import type { ChatMessage } from '@/types/models';

/** The two callbacks design §3-2 (a) adds (not in `UsePendingMessagesOptions` before the fix). */
interface OutcomeCallbacks {
  onOutcomeUnknown?: (content: string, options: OptimisticSendOptions, info: { operationKeys: string[] }) => void;
  onDelivered?: (content: string, options: OptimisticSendOptions, info: { liveSame: boolean }) => void;
}

const ONLINE: PendingConnectivity = { offline: false, reachable: true };
const OFFLINE: PendingConnectivity = { offline: true, reachable: false };
const OPTIONS: OptimisticSendOptions = { cliToolId: 'claude' };
const OTHER_INSTANCE: OptimisticSendOptions = { cliToolId: 'claude', instanceId: 'claude-2' };
const flush = (ms = 10) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

const unknown500 = () => new ApiError('submit could not be confirmed', 500, { error: 'x', sendOutcome: 'unknown' });
const network = () => new ApiError('Failed to fetch', 0, undefined, 'network');
const bad400 = () => new ApiError('content is required', 400, { error: 'content is required', sendOutcome: 'not_sent' });
const offline = () => new ApiError('No network connection', 0, undefined, 'offline');
const created = (content: string) => ({ id: 'srv-x', role: 'user', content, timestamp: new Date() });

function echo(content: string, id: string, operationKeys?: string[]): ChatMessage {
  return {
    id, worktreeId: 'w1', role: 'user', content, timestamp: new Date(Date.now() + 1000), messageType: 'normal', archived: false,
    ...(operationKeys === undefined ? {} : { operationKeys }),
  };
}

/** The keys a send call carried in its options: `[operationKey]` when it is a string, else undefined. */
function sentKeys(sendFn: { mock: { calls: ReadonlyArray<readonly unknown[]> } }, call: number): string[] | undefined {
  const options = sendFn.mock.calls[call]?.[1];
  const key =
    typeof options === 'object' && options !== null && 'operationKey' in options
      ? options.operationKey
      : undefined;
  return typeof key === 'string' ? [key] : undefined;
}

interface Props {
  serverMessages: ChatMessage[];
  connectivity: PendingConnectivity;
}

/** The hook as `useOptimisticPaneMessages` wires it, plus the two callbacks. */
function renderPending(sendFn: SendFn, callbacks: OutcomeCallbacks, extra: Partial<UsePendingMessagesOptions> = {}, wrapper?: React.FC<{ children: React.ReactNode }>) {
  return renderHook(
    ({ serverMessages, connectivity }: Props) =>
      usePendingMessages({
        worktreeId: 'w1',
        serverMessages,
        sendFn,
        connectivity,
        resendGraceMs: 5,
        isOutcomeUnknown: isSendOutcomeUnknown,
        holdInFlightOnTimeout: true,
        ...extra,
        ...(callbacks as Partial<UsePendingMessagesOptions>),
      }),
    { initialProps: { serverMessages: [], connectivity: ONLINE } as Props, ...(wrapper ? { wrapper } : {}) },
  );
}

function deferredSend() {
  const answers: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
  const sendFn = vi.fn(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
  return { sendFn, answers };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('[#4638 S15 §3-2 (a)] onOutcomeUnknown: the latest attempt’s unknown answer, once', () => {
  it.each([
    ['500 sendOutcome:unknown', unknown500],
    ['the fetch rejected (network)', network],
  ])('%s → onOutcomeUnknown(content, options) once; onDelivered not called', async (_name, make) => {
    const onOutcomeUnknown = vi.fn();
    const onDelivered = vi.fn();
    const sendFn = vi.fn(() => Promise.reject(make()));
    const { result } = renderPending(sendFn, { onOutcomeUnknown, onDelivered });
    act(() => result.current.sendOptimistic('hello', OTHER_INSTANCE));
    await flush();
    expect(result.current.pending[0]?.status).toBe('unknown');
    expect(sentKeys(sendFn, 0)).toHaveLength(1);
    expect(onOutcomeUnknown.mock.calls).toEqual([['hello', OTHER_INSTANCE, { operationKeys: sentKeys(sendFn, 0) }]]);
    expect(onDelivered).not.toHaveBeenCalled();
  });

  it.each([
    ['400 sendOutcome:not_sent', bad400],
  ])('(negative control) %s: neither is called (the row fails, nothing to ask)', async (_name, make) => {
    const onOutcomeUnknown = vi.fn();
    const onDelivered = vi.fn();
    const { result } = renderPending(vi.fn(() => Promise.reject(make())), { onOutcomeUnknown, onDelivered });
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush();
    expect(result.current.pending[0]?.status).toBe('error');
    expect({ unknown: onOutcomeUnknown.mock.calls.length, delivered: onDelivered.mock.calls.length }).toEqual({ unknown: 0, delivered: 0 });
  });

  it('(negative control) offline (refused before it was sent): parked, neither is called', async () => {
    const onOutcomeUnknown = vi.fn();
    const onDelivered = vi.fn();
    const { result, rerender } = renderPending(vi.fn(() => Promise.reject(offline())), { onOutcomeUnknown, onDelivered });
    rerender({ serverMessages: [], connectivity: OFFLINE });
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush();
    expect(result.current.pending[0]?.queued).toBe(true);
    expect({ unknown: onOutcomeUnknown.mock.calls.length, delivered: onDelivered.mock.calls.length }).toEqual({ unknown: 0, delivered: 0 });
  });

  it('(negative control, Q5 reversed, m17) a 201 whose echo does not come in two windows: the row is unknown by the clock, onOutcomeUnknown is not called', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const onOutcomeUnknown = vi.fn();
    const { result } = renderPending(vi.fn(() => Promise.resolve(created('hello'))), { onOutcomeUnknown });
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush();
    act(() => {
      vi.advanceTimersByTime(DEFAULT_PENDING_TIMEOUT_MS);
    });
    act(() => {
      vi.advanceTimersByTime(DEFAULT_PENDING_TIMEOUT_MS);
    });
    expect(result.current.pending[0]?.status).toBe('unknown');
    expect(onOutcomeUnknown).not.toHaveBeenCalled();
  });

  it('T13: an older attempt’s late unknown answer calls nothing; the latest attempt’s does (m16)', async () => {
    const onOutcomeUnknown = vi.fn();
    const { sendFn, answers } = deferredSend();
    // Without holdInFlightOnTimeout the clock fails the row while attempt 1 is in flight, so it can be retried.
    const { result } = renderPending(sendFn, { onOutcomeUnknown }, { holdInFlightOnTimeout: false, timeoutMs: 20 });
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush(40);
    expect(result.current.pending[0]?.status).toBe('error');
    act(() => result.current.retry(result.current.pending[0]!.tempId));
    await flush();
    expect(sendFn).toHaveBeenCalledTimes(2);
    await act(async () => {
      answers[0]!.reject(unknown500());
    });
    await flush();
    expect(onOutcomeUnknown).not.toHaveBeenCalled();
    await act(async () => {
      answers[1]!.reject(unknown500());
    });
    await flush();
    expect(sentKeys(sendFn, 1)).toHaveLength(1);
    expect(onOutcomeUnknown.mock.calls).toEqual([['hello', OPTIONS, { operationKeys: sentKeys(sendFn, 1) }]]);
  });
});

describe('[#4638 S15 §3-2 (a)] onDelivered: the text arrived (S1・S2 or the echo)', () => {
  it('the send resolved (S1): onDelivered(content, options, { liveSame: false }) once; onOutcomeUnknown not called', async () => {
    const onOutcomeUnknown = vi.fn();
    const onDelivered = vi.fn();
    const { result } = renderPending(vi.fn(() => Promise.resolve(created('hello'))), { onOutcomeUnknown, onDelivered });
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush();
    expect(onDelivered.mock.calls).toEqual([['hello', OPTIONS, { liveSame: false }]]);
    expect(onOutcomeUnknown).not.toHaveBeenCalled();
  });

  it('T14 (i): an unknown row taken by its echo: onDelivered(content, options, { liveSame: false })', async () => {
    const onDelivered = vi.fn();
    const sendFn = vi.fn(() => Promise.reject(network()));
    const { result, rerender } = renderPending(sendFn, { onDelivered });
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush();
    expect(result.current.pending[0]?.status).toBe('unknown');
    expect(onDelivered).not.toHaveBeenCalled();
    rerender({ serverMessages: [echo('hello', 'srv-1', sentKeys(sendFn, 0))], connectivity: ONLINE });
    await flush();
    expect(result.current.pending).toHaveLength(0);
    expect(onDelivered.mock.calls).toEqual([['hello', OPTIONS, { liveSame: false }]]);
  });

  it('T14 (ii): two rows of the same text and target, both unknown — the first one’s echo: liveSame true (P3-2)', async () => {
    const onDelivered = vi.fn();
    const sendFn = vi.fn(() => Promise.reject(network()));
    const { result, rerender } = renderPending(sendFn, { onDelivered });
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush();
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush();
    expect(result.current.pending.map((p) => p.status)).toEqual(['unknown', 'unknown']);
    rerender({ serverMessages: [echo('hello', 'srv-1', sentKeys(sendFn, 0))], connectivity: ONLINE });
    await flush();
    expect(result.current.pending).toHaveLength(1);
    expect(onDelivered.mock.calls).toEqual([['hello', OPTIONS, { liveSame: true }]]);
    rerender({ serverMessages: [echo('hello', 'srv-1', sentKeys(sendFn, 0)), echo('hello', 'srv-2', sentKeys(sendFn, 1))], connectivity: ONLINE });
    await flush();
    expect(result.current.pending).toHaveLength(0);
    expect(onDelivered.mock.calls).toEqual([
      ['hello', OPTIONS, { liveSame: true }],
      ['hello', OPTIONS, { liveSame: false }],
    ]);
  });

  it('T14: the same text to another target is not the same row (liveSame false)', async () => {
    const onDelivered = vi.fn();
    const sendFn = vi.fn(() => Promise.reject(network()));
    const { result, rerender } = renderPending(sendFn, { onDelivered });
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush();
    act(() => result.current.sendOptimistic('hello', OTHER_INSTANCE));
    await flush();
    rerender({ serverMessages: [echo('hello', 'srv-1', sentKeys(sendFn, 0))], connectivity: ONLINE });
    await flush();
    expect(onDelivered.mock.calls).toEqual([['hello', OPTIONS, { liveSame: false }]]);
  });

  it('(negative control) a failed (error) row taken by an echo: onDelivered not called (it was never unknown or sending)', async () => {
    const onDelivered = vi.fn();
    const sendFn = vi.fn(() => Promise.reject(bad400()));
    const { result, rerender } = renderPending(sendFn, { onDelivered });
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush();
    expect(result.current.pending[0]?.status).toBe('error');
    rerender({ serverMessages: [echo('hello', 'srv-1', sentKeys(sendFn, 0))], connectivity: ONLINE });
    await flush();
    expect(result.current.pending).toHaveLength(0);
    expect(onDelivered).not.toHaveBeenCalled();
  });
});

describe('[#4638 S15 R-g] React StrictMode: each callback once, no warning (P2-1, m26)', () => {
  const Strict: React.FC<{ children: React.ReactNode }> = ({ children }) => <React.StrictMode>{children}</React.StrictMode>;

  it('an unknown answer: onOutcomeUnknown once, no console.error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const onOutcomeUnknown = vi.fn();
    const { result } = renderPending(vi.fn(() => Promise.reject(unknown500())), { onOutcomeUnknown }, {}, Strict);
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush();
    expect(onOutcomeUnknown).toHaveBeenCalledTimes(1);
    expect(errors).not.toHaveBeenCalled();
  });

  it('an S1 answer, then an unknown row’s echo: onDelivered once each, no console.error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const onDelivered = vi.fn();
    const sendFn = vi
      .fn()
      .mockImplementationOnce(() => Promise.resolve(created('first')))
      .mockImplementationOnce(() => Promise.reject(network()));
    const { result, rerender } = renderPending(sendFn as SendFn, { onDelivered }, {}, Strict);
    act(() => result.current.sendOptimistic('first', OPTIONS));
    await flush();
    expect(onDelivered).toHaveBeenCalledTimes(1);
    act(() => result.current.sendOptimistic('second', OPTIONS));
    await flush();
    rerender({ serverMessages: [echo('second', 'srv-2', sentKeys(sendFn, 1))], connectivity: ONLINE });
    await flush();
    expect(onDelivered).toHaveBeenCalledTimes(2);
    expect(onDelivered.mock.calls[1]).toEqual(['second', OPTIONS, { liveSame: false }]);
    expect(errors).not.toHaveBeenCalled();
  });
});

/**
 * Issue #4638 S15 t3 (I-2′ 3, reinstruct-4638-term-s15-t3.md T-γ's endings the face cannot make): the yes of a
 * confirmed resend (`options.resendOf`) goes with its row — never into what is sent, told with that row's
 * delivery only, and gone when the row ends another way: the caller's gate hold (`SEND_HELD_BY_GATE`) and the
 * page's not-sent refusal (`isNotSent`). A later unconfirmed row of the same text is told without it (μ7).
 */
describe('[#4638 S15 t3 T-γ・I-2′ 3] the yes of a confirmed resend lives and goes with its row', () => {
  const YES = { key: 'draft-split-0', text: 'hello', target: 'w1\u0000claude' };
  const RESEND: OptimisticSendOptions = { ...OPTIONS, resendOf: YES };

  it('the row’s S1: onDelivered tells its yes; what is sent carries none', async () => {
    const onDelivered = vi.fn();
    const sendFn = vi.fn(async (content: string, _options?: OptimisticSendOptions) => created(content));
    const { result } = renderPending(sendFn, { onDelivered });
    act(() => result.current.sendOptimistic('hello', RESEND));
    await flush();
    expect(sendFn.mock.calls).toEqual([
      ['hello', { ...OPTIONS, operationKey: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/) }],
    ]);
    expect(onDelivered.mock.calls).toEqual([['hello', OPTIONS, { liveSame: false, resendOf: YES }]]);
  });

  it('the row’s echo (still sending): onDelivered tells its yes', async () => {
    const onDelivered = vi.fn();
    const { sendFn } = deferredSend();
    const { result, rerender } = renderPending(sendFn, { onDelivered });
    act(() => result.current.sendOptimistic('hello', RESEND));
    await flush();
    rerender({ serverMessages: [echo('hello', 'srv-1', sentKeys(sendFn, 0))], connectivity: ONLINE });
    await flush();
    expect(onDelivered.mock.calls).toEqual([['hello', OPTIONS, { liveSame: false, resendOf: YES }]]);
  });

  it.each([
    ['the caller’s gate holds it (SEND_HELD_BY_GATE)', { sendNotSent: 'held' as const }, {}],
    ['the page’s gate refuses it (isNotSent)', 'refused', { isNotSent: (e: unknown) => e === 'refused', onNotSent: () => undefined }],
  ])('%s; then an unconfirmed row of the same text arrives: told without a yes', async (_name, first, extra) => {
    const onDelivered = vi.fn();
    let call = 0;
    const sendFn = vi.fn(async (content: string) => {
      call += 1;
      if (call === 1) {
        if (first === 'refused') throw first;
        return first;
      }
      return created(content);
    });
    const { result } = renderPending(sendFn, { onDelivered }, extra as Partial<UsePendingMessagesOptions>);
    act(() => result.current.sendOptimistic('hello', RESEND));
    await flush();
    expect(onDelivered).not.toHaveBeenCalled();
    act(() => result.current.sendOptimistic('hello', OPTIONS));
    await flush();
    expect(onDelivered.mock.calls).toHaveLength(1);
    expect(onDelivered.mock.calls[0]![2]).not.toHaveProperty('resendOf', YES);
    expect((onDelivered.mock.calls[0]![2] as { resendOf?: unknown }).resendOf).toBeUndefined();
  });
});
