/**
 * Issue #4962 — a row ends by its send's operation keys: a transcript row holding one of its keys, the message id
 * its 201 answered with, or (for an unknown confirmed resend) the first send's key; text, seat and time are not
 * looked at. The next attempt keeps the key unless the server itself answered unknown (not in-progress) or the
 * key conflicted; a replayed 201 ends the row and tells whether an earlier send of that key had arrived.
 *
 * Every scene runs for three targets: the primary claude seat, an extra claude seat, and a codex instance.
 *
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  isSendOutcomeUnknown,
  SEND_HELD_BY_GATE,
  usePendingMessages,
  type OptimisticResendOf,
  type OptimisticSendOptions,
  type PendingConnectivity,
  type UsePendingMessagesOptions,
} from '@/hooks/usePendingMessages';
import { readSendRoleRefusal } from '@/components/worktree/role-refusal-notice';
import { readSendTargetChanged } from '@/components/worktree/send-refusal-notice';
import { ApiError } from '@/lib/api-client';
import type { ChatMessage } from '@/types/models';
import {
  SEND_OPERATION_IN_PROGRESS_CODE,
  SEND_OPERATION_KEY_CONFLICT_CODE,
  isSendOperationKey,
} from '@/types/send-operation-key';

const TEXT = 'hello';
const FIRST = 'first-key-4962-0001';
const OTHER_KEY = 'other-key-4962-0001';
const ONLINE: PendingConnectivity = { offline: false, reachable: true };
const PAGE_REFUSED = new Error('the page gate refused it');
const CLOCK_MS = 600_000;
const GRACE_MS = 5;

type Answer =
  | 'created'
  | 'replayed'
  | 'replayed-archived'
  | 'lost'
  | 'unreadable-2xx'
  | 'unknown'
  | 'unknown-replayed'
  | 'in-progress'
  | 'in-progress-replayed'
  | 'conflict'
  | 'not-sent'
  | 'page-gate'
  | 'held';

function answerOf(result: Answer): unknown {
  switch (result) {
    case 'created': return { id: 'srv' };
    case 'replayed': return { id: 'srv', replayed: true };
    case 'replayed-archived': return { id: 'srv', replayed: true, archived: true };
    case 'lost': return new ApiError('down', 0, undefined, 'network');
    case 'unreadable-2xx': return new ApiError('Unexpected send answer', 200, { sendOutcome: 'unknown' }, 'http');
    case 'unknown': return new ApiError('refused', 500, { error: 'refused', sendOutcome: 'unknown' });
    case 'unknown-replayed':
      return new ApiError('refused', 500, { error: 'refused', sendOutcome: 'unknown', replayed: true });
    case 'in-progress':
      return new ApiError('refused', 409, { code: SEND_OPERATION_IN_PROGRESS_CODE, sendOutcome: 'unknown' });
    case 'in-progress-replayed':
      return new ApiError('refused', 409, {
        code: SEND_OPERATION_IN_PROGRESS_CODE,
        sendOutcome: 'unknown',
        replayed: true,
      });
    case 'conflict':
      return new ApiError('refused', 409, { code: SEND_OPERATION_KEY_CONFLICT_CODE, sendOutcome: 'not_sent' });
    case 'not-sent': return new ApiError('refused', 500, { error: 'refused', sendOutcome: 'not_sent' });
    case 'page-gate': return PAGE_REFUSED;
    case 'held': return SEND_HELD_BY_GATE;
    default: return { id: 'srv' };
  }
}

const row = ({
  id,
  key,
  role = 'user',
  content = 'a transcript message',
  archived = false,
}: {
  id: string;
  key?: string;
  role?: ChatMessage['role'];
  content?: string;
  archived?: boolean;
}): ChatMessage => ({
  id,
  worktreeId: 'w1',
  role,
  content,
  timestamp: new Date(Date.now()),
  messageType: 'normal',
  archived,
  ...(key !== undefined ? { operationKeys: [key] } : {}),
});

const tick = (ms = 1) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const oneClock = () => tick(CLOCK_MS + 10);

interface Props {
  serverMessages: ChatMessage[];
  connectivity: PendingConnectivity;
}

/** What a send was called with: its text and a copy of its options. */
interface SentCall {
  content: string;
  options: OptimisticSendOptions;
}

const keyOf = (call: SentCall | undefined): string => {
  const value = call?.options.operationKey;
  if (value === undefined) return 'no key';
  return isSendOperationKey(value) ? value : 'bad key';
};

function open(
  start: PendingConnectivity = ONLINE,
  told: { onSent?: () => void | Promise<void> } = {},
  TO: OptimisticSendOptions = { cliToolId: 'claude' },
) {
  const answers: Array<{ result: Answer; until?: Promise<void> }> = [];
  const calls: SentCall[] = [];
  const sentBehavior = told.onSent ?? (() => Promise.resolve());
  const onSent = vi.fn(() => sentBehavior());
  const onDelivered = vi.fn();
  const onOutcomeUnknown = vi.fn();
  const onResendAnswered = vi.fn();
  const sendFn = async (content: string, options: OptimisticSendOptions) => {
    calls.push({ content, options: { ...options } });
    const next = answers.shift() ?? { result: 'created' as const, until: undefined };
    if (next.until) await next.until;
    const answer = answerOf(next.result);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  let props: Props = { serverMessages: [], connectivity: start };
  const hook = renderHook(
    (p: Props) => usePendingMessages({
      worktreeId: 'w1',
      serverMessages: p.serverMessages,
      connectivity: p.connectivity,
      sendFn,
      onSent,
      onDelivered,
      onOutcomeUnknown,
      onResendAnswered,
      resendGraceMs: GRACE_MS,
      timeoutMs: CLOCK_MS,
      isOutcomeUnknown: isSendOutcomeUnknown,
      holdInFlightOnTimeout: true,
      isNotSent: (error) => error === PAGE_REFUSED,
      readRoleRefusal: readSendRoleRefusal,
      readTargetChanged: readSendTargetChanged,
    } satisfies UsePendingMessagesOptions),
    { initialProps: props },
  );
  const render = async (next: Partial<Props>) => {
    props = { ...props, ...next };
    hook.rerender(props);
    await tick();
  };
  const hold = (result: Answer) => {
    let release!: () => void;
    answers.push({ result, until: new Promise<void>((resolve) => { release = resolve; }) });
    return {
      release,
      answer: async () => {
        await act(async () => { release(); });
        await tick();
      },
    };
  };
  const screen = {
    calls,
    onSent,
    onDelivered,
    onOutcomeUnknown,
    onResendAnswered,
    render,
    hold,
    ids: () => hook.result.current.pending.map((p) => p.tempId),
    row: (id: string) => hook.result.current.pending.find((p) => p.tempId === id),
    send: async (text: string, result?: Answer, options?: OptimisticSendOptions) => {
      if (result !== undefined) answers.push({ result });
      const before = new Set(hook.result.current.pending.map((p) => p.tempId));
      act(() => hook.result.current.sendOptimistic(text, options ?? TO));
      const id = hook.result.current.pending.find((p) => !before.has(p.tempId))?.tempId ?? 'no row';
      await tick();
      return id;
    },
    press: async (id: string, result: Answer, confirmedResend = false) => {
      answers.push({ result });
      act(() => hook.result.current.retry(id, confirmedResend ? { confirmedResend } : undefined));
      await tick();
    },
    discard: async (id: string) => {
      act(() => { hook.result.current.discard(id); });
      await tick();
    },
  };
  return screen;
}

const SEATS: ReadonlyArray<readonly [string, OptimisticSendOptions]> = [
  ['primary claude', { cliToolId: 'claude' }],
  ['extra claude seat', { cliToolId: 'claude', instanceId: 'claude-2' }],
  ['codex instance', { cliToolId: 'codex', instanceId: 'codex' }],
];

const HOOK = readFileSync(join(__dirname, '../../../src/hooks/usePendingMessages.ts'), 'utf8');

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe.each(SEATS)('[#4962] %s', (_seatName, seatTo) => {
  const TO = seatTo;
  const openScreen = (start: PendingConnectivity = ONLINE, told: { onSent?: () => void | Promise<void> } = {}) => open(start, told, TO);
  const resendOf = (firstKeys: string[]): OptimisticResendOf => ({
    key: 'draft-4962',
    text: TEXT,
    target: TO.instanceId ?? TO.cliToolId,
    operationKeys: firstKeys,
  });

  it('K1: the sent key has the key shape; callbacks and the row keep options without an operationKey', async () => {
    const screen = openScreen();
    const first = await screen.send(TEXT, 'created');
    expect.soft(screen.calls).toHaveLength(1);
    expect.soft(keyOf(screen.calls[0])).toMatch(/^[0-9a-f]{32}$/);
    expect.soft(screen.onDelivered).toHaveBeenCalledTimes(1);
    const deliveredOptions = screen.onDelivered.mock.calls[0]?.[1] as OptimisticSendOptions | undefined;
    expect.soft(deliveredOptions).toEqual(TO);
    expect.soft('operationKey' in (deliveredOptions ?? {})).toBe(false);
    expect.soft(screen.row(first)?.options).toEqual(TO);
    expect.soft('operationKey' in (screen.row(first)?.options ?? {})).toBe(false);

    const second = await screen.send(TEXT, 'lost');
    expect.soft(screen.calls).toHaveLength(2);
    expect.soft(keyOf(screen.calls[1])).toMatch(/^[0-9a-f]{32}$/);
    expect.soft(screen.onOutcomeUnknown).toHaveBeenCalledTimes(1);
    const unknownOptions = screen.onOutcomeUnknown.mock.calls[0]?.[1] as OptimisticSendOptions | undefined;
    expect.soft(unknownOptions).toEqual(TO);
    expect.soft('operationKey' in (unknownOptions ?? {})).toBe(false);
    expect.soft(screen.row(second)?.options).toEqual(TO);
    expect.soft('operationKey' in (screen.row(second)?.options ?? {})).toBe(false);
  });

  it.each([
    { first: 'lost' as const, second: 'same' as const },
    { first: 'unreadable-2xx' as const, second: 'same' as const },
    { first: 'in-progress' as const, second: 'same' as const },
    { first: 'not-sent' as const, second: 'same' as const },
    { first: 'created' as const, second: 'same' as const },
    { first: 'unknown' as const, second: 'new' as const },
    { first: 'conflict' as const, second: 'new' as const },
  ])('K2: after $first the next POST takes a $second key', async ({ first, second }) => {
    const screen = openScreen();
    const id = await screen.send(TEXT, first);
    if (first === 'created') {
      await oneClock();
      await oneClock();
      expect.soft(screen.row(id)?.status).toBe('unknown');
    } else if (first === 'not-sent' || first === 'conflict') {
      expect.soft(screen.row(id)?.status).toBe('error');
    } else {
      expect.soft(screen.row(id)?.status).toBe('unknown');
    }
    await screen.press(id, 'created', true);
    expect.soft(screen.calls).toHaveLength(2);
    const firstKey = keyOf(screen.calls[0]);
    const secondKey = keyOf(screen.calls[1]);
    expect.soft(firstKey).toMatch(/^[0-9a-f]{32}$/);
    expect.soft(secondKey).toMatch(/^[0-9a-f]{32}$/);
    if (second === 'same') expect.soft(secondKey).toBe(firstKey);
    else expect.soft(secondKey).not.toBe(firstKey);
  });

  it('K3: lost → confirmed resend answered not sent → once more: all three POSTs keep the same key', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'lost');
    expect.soft(screen.row(id)?.status).toBe('unknown');
    await screen.press(id, 'not-sent', true);
    expect.soft(screen.row(id)?.status).toBe('unknown');
    expect.soft(screen.ids()).toEqual([id]);
    await screen.press(id, 'created', true);
    expect.soft(screen.calls).toHaveLength(3);
    const keys = screen.calls.map((call) => keyOf(call));
    expect.soft(keys[0]).toMatch(/^[0-9a-f]{32}$/);
    expect.soft(keys).toEqual([keys[0], keys[0], keys[0]]);
  });

  it('K4: lost → confirmed resend refused by the page gate → once more: all three keep the same key', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'lost');
    const firstKey = keyOf(screen.calls[0]);
    await screen.press(id, 'page-gate', true);
    expect.soft(screen.row(id)?.status).toBe('unknown');
    expect.soft(screen.row(id)?.operationKeys).toEqual([firstKey]);
    expect.soft(screen.ids()).toEqual([id]);
    await screen.press(id, 'created', true);
    expect.soft(screen.calls).toHaveLength(3);
    const keys = screen.calls.map((call) => keyOf(call));
    expect.soft(keys[0]).toMatch(/^[0-9a-f]{32}$/);
    expect.soft(keys).toEqual([keys[0], keys[0], keys[0]]);
  });

  it('K5: unknown → confirmed resend refused by the page gate → once more: the third key differs from the first', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'unknown');
    const firstKey = keyOf(screen.calls[0]);
    await screen.press(id, 'page-gate', true);
    expect.soft(screen.row(id)?.status).toBe('unknown');
    expect.soft(screen.row(id)?.operationKeys).toEqual([firstKey]);
    expect.soft(screen.ids()).toEqual([id]);
    await screen.press(id, 'created', true);
    expect.soft(screen.calls).toHaveLength(3);
    const secondKey = keyOf(screen.calls[1]);
    const thirdKey = keyOf(screen.calls[2]);
    expect.soft(firstKey).toMatch(/^[0-9a-f]{32}$/);
    expect.soft(secondKey).not.toBe(firstKey);
    expect.soft(thirdKey).not.toBe(firstKey);
    expect.soft(thirdKey).not.toBe(secondKey);
  });

  it('K6: lost → confirmed resend answered conflict: the row stays unknown', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'lost');
    await screen.press(id, 'conflict', true);
    await tick(50);
    expect.soft(screen.ids()).toEqual([id]);
    expect.soft(screen.row(id)?.status).toBe('unknown');
    const key = keyOf(screen.calls[0]);
    await screen.render({ serverMessages: [row({ id: 'own', key })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('K6: a conflict on the first send fails the row', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'conflict');
    await tick(50);
    expect.soft(screen.row(id)?.status).toBe('error');
    expect.soft(screen.ids()).toEqual([id]);
    await screen.discard(id);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('E1: created → the same key row ends it; a same-text row with no key or another key does not', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'created');
    const key = keyOf(screen.calls[0]);
    await screen.render({ serverMessages: [row({ id: 'keyless', content: TEXT })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([id]);
    await screen.render({ serverMessages: [row({ id: 'other-key', key: OTHER_KEY, content: TEXT })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([id]);
    await screen.render({ serverMessages: [row({ id: 'same-key', key })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it.each([
    ['(a) the first send’s number', 0],
    ['(b) the resend’s number', 1],
  ] as const)('E2 %s ends the row after unknown → a new key', async (_label, pick) => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'unknown');
    await screen.press(id, 'unknown', true);
    const keys = [keyOf(screen.calls[0]), keyOf(screen.calls[1])];
    expect.soft(keys[0]).toMatch(/^[0-9a-f]{32}$/);
    expect.soft(keys[1]).not.toBe(keys[0]);
    expect.soft(screen.ids()).toEqual([id]);
    await screen.render({ serverMessages: [row({ id: 'by-key', key: keys[pick] })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('E3: the first send’s one key row ends both the lost row and the confirmed resend answered not sent', async () => {
    const screen = openScreen();
    const b = await screen.send(TEXT, 'lost');
    const firstKey = keyOf(screen.calls[0]);
    const resend = resendOf([firstKey]);
    const a = await screen.send(TEXT, 'not-sent', { ...TO, resendOf: resend });
    expect.soft(screen.row(b)?.status).toBe('unknown');
    expect.soft(screen.row(a)?.status).toBe('unknown');
    expect.soft(screen.ids()).toEqual([b, a]);
    await screen.render({ serverMessages: [row({ id: 'first-row', key: firstKey })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(1);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledWith('arrived');
    expect.soft(screen.onDelivered).toHaveBeenCalledTimes(2);
    const resends = screen.onDelivered.mock.calls.map((call) => call[2]?.resendOf);
    expect.soft(resends).toEqual([undefined, resend]);
  });

  it('E4: a server without keys ends by the id its 201 answered with, not another id', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'created');
    await screen.render({ serverMessages: [row({ id: 'other-id' })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([id]);
    await screen.render({ serverMessages: [row({ id: 'srv' })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('E5: the row with the 201 id shown before the answer ends the row when the answer comes, without moving history', async () => {
    const screen = openScreen();
    const held = screen.hold('created');
    const id = await screen.send(TEXT);
    await screen.render({ serverMessages: [row({ id: 'srv' })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([id]);
    await held.answer();
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('E6: an assistant row with the same key ends nothing', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'created');
    const key = keyOf(screen.calls[0]);
    await screen.render({ serverMessages: [row({ id: 'assistant', key, role: 'assistant' })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([id]);
    await screen.render({ serverMessages: [row({ id: 'user', key })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it.each([
    { archived: false, kind: 'arrived' as const },
    { archived: true, kind: 'arrived-before-session' as const },
  ])('F1: a visible first-send key ends a not-sent confirmed resend ($kind)', async ({ archived, kind }) => {
    const screen = openScreen();
    await screen.render({ serverMessages: [row({ id: 'first', key: FIRST, archived })] });
    await screen.send(TEXT, 'not-sent', { ...TO, resendOf: resendOf([FIRST]) });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(1);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledWith(kind);
    expect.soft(screen.onDelivered).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'created then two clocks', first: 'created' as const },
    { name: 'lost', first: 'lost' as const },
  ])('F2: a resend that may have arrived stays through its first-send key ($name)', async ({ first }) => {
    const screen = openScreen();
    await screen.render({ serverMessages: [row({ id: 'first', key: FIRST })] });
    const id = await screen.send(TEXT, first, { ...TO, resendOf: resendOf([FIRST]) });
    if (first === 'created') {
      await oneClock();
      await oneClock();
    }
    await tick(50);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(0);
    expect.soft(screen.ids()).toEqual([id]);
    expect.soft(screen.row(id)?.status).toBe('unknown');
    await screen.discard(id);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('F3: a confirmed resend held by the gate, still sending, is not ended by the first send’s key', async () => {
    const screen = openScreen();
    await screen.render({ serverMessages: [row({ id: 'first', key: FIRST })] });
    const id = await screen.send(TEXT, 'held', { ...TO, resendOf: resendOf([FIRST]) });
    await tick(50);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(0);
    expect.soft(screen.ids()).toEqual([id]);
    expect.soft(screen.row(id)).toMatchObject({ status: 'sending', gateHeld: true });
    const key = keyOf(screen.calls[0]);
    await screen.render({ serverMessages: [row({ id: 'first', key: FIRST }), row({ id: 'own', key })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('F4: the confirmed resend’s own key is not the first send’s key', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'created', { ...TO, resendOf: resendOf([FIRST]) });
    const key = keyOf(screen.calls[0]);
    expect.soft(key).not.toBe(FIRST);
    expect.soft(key).toMatch(/^[0-9a-f]{32}$/);
    expect.soft(screen.row(id)?.operationKeys).toEqual([key]);
    await screen.render({ serverMessages: [row({ id: 'own', key })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('R1: lost → same key → replayed: the row stays until onSent ends, then ends with arrived and one delivery', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const screen = openScreen(ONLINE, { onSent: () => gate });
    const id = await screen.send(TEXT, 'lost');
    const key = keyOf(screen.calls[0]);
    await screen.press(id, 'replayed', true);
    expect.soft(screen.ids()).toEqual([id]);
    await act(async () => { release(); });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(1);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledWith('arrived');
    expect.soft(screen.onDelivered).toHaveBeenCalledTimes(1);
    expect.soft(key).toMatch(/^[0-9a-f]{32}$/);
  });

  it('R1: lost → same key → replayed-archived: the row ends with arrived-before-session', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const screen = openScreen(ONLINE, { onSent: () => gate });
    const id = await screen.send(TEXT, 'lost');
    await screen.press(id, 'replayed-archived', true);
    expect.soft(screen.ids()).toEqual([id]);
    await act(async () => { release(); });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(1);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledWith('arrived-before-session');
  });

  it('R1: created (unknown after two clocks) → same key → replayed: tells arrived once', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'created');
    await oneClock();
    await oneClock();
    expect.soft(screen.row(id)?.status).toBe('unknown');
    await screen.press(id, 'replayed', true);
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(1);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledWith('arrived');
  });

  it('R2: replayed still ends the row when onSent rejects', async () => {
    const screen = openScreen(ONLINE, { onSent: () => Promise.reject(new Error('refetch failed')) });
    const id = await screen.send(TEXT, 'lost');
    await screen.press(id, 'replayed', true);
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(1);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledWith('arrived');
  });

  it('R2: replayed still ends the row when onSent throws synchronously', async () => {
    const screen = openScreen(ONLINE, { onSent: () => { throw new Error('refetch failed'); } });
    const id = await screen.send(TEXT, 'lost');
    await screen.press(id, 'replayed', true);
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(1);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledWith('arrived');
  });

  it('R3: a created answer without replayed leaves the row after onSent ends', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'created');
    await tick(50);
    expect.soft(screen.ids()).toEqual([id]);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(0);
    const key = keyOf(screen.calls[0]);
    await screen.render({ serverMessages: [row({ id: 'own', key })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('R4: a single send answered replayed ends without a message', async () => {
    const screen = openScreen();
    await screen.send(TEXT, 'replayed');
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(0);
  });

  it('R4: unknown → new key → replayed ends without a message', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'unknown');
    await screen.press(id, 'replayed', true);
    expect.soft(screen.calls).toHaveLength(2);
    expect.soft(keyOf(screen.calls[1])).not.toBe(keyOf(screen.calls[0]));
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(0);
  });

  it('R5: the key row arriving during onSent ends the row first; the message is told once and delivery twice', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const screen = openScreen(ONLINE, { onSent: () => gate });
    const id = await screen.send(TEXT, 'lost');
    const key = keyOf(screen.calls[0]);
    await screen.press(id, 'replayed', true);
    expect.soft(screen.ids()).toEqual([id]);
    await screen.render({ serverMessages: [row({ id: 'key-row', key })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
    expect.soft(screen.onDelivered).toHaveBeenCalledTimes(2);
    await act(async () => { release(); });
    await tick(50);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(1);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledWith('arrived');
  });

  it('R6: lost → same key → unknown-replayed: tells still-unknown once, the row stays unknown and the next key is new', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'lost');
    await screen.press(id, 'unknown-replayed', true);
    await tick(50);
    expect.soft(screen.ids()).toEqual([id]);
    expect.soft(screen.row(id)?.status).toBe('unknown');
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(1);
    expect.soft(screen.onResendAnswered).toHaveBeenCalledWith('still-unknown');
    const firstKey = keyOf(screen.calls[0]);
    const secondKey = keyOf(screen.calls[1]);
    expect.soft(secondKey).toBe(firstKey);
    await screen.press(id, 'created', true);
    expect.soft(screen.calls).toHaveLength(3);
    const thirdKey = keyOf(screen.calls[2]);
    expect.soft(thirdKey).not.toBe(firstKey);
    expect.soft(thirdKey).not.toBe(secondKey);
    await screen.render({ serverMessages: [row({ id: 'own', key: thirdKey })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('R6: lost → same key → in-progress-replayed tells nothing', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'lost');
    await screen.press(id, 'in-progress-replayed', true);
    await tick(50);
    expect.soft(screen.ids()).toEqual([id]);
    expect.soft(screen.row(id)?.status).toBe('unknown');
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(0);
    const key = keyOf(screen.calls[0]);
    await screen.render({ serverMessages: [row({ id: 'own', key })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('R6: a single send answered unknown-replayed tells nothing', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'unknown-replayed');
    await tick(50);
    expect.soft(screen.ids()).toEqual([id]);
    expect.soft(screen.row(id)?.status).toBe('unknown');
    expect.soft(screen.onResendAnswered).toHaveBeenCalledTimes(0);
    const key = keyOf(screen.calls[0]);
    await screen.render({ serverMessages: [row({ id: 'own', key })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('R7: onOutcomeUnknown lists all keys of the row, once for lost', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'lost');
    const key = keyOf(screen.calls[0]);
    await tick(50);
    expect.soft(screen.onOutcomeUnknown).toHaveBeenCalledTimes(1);
    expect.soft(screen.onOutcomeUnknown.mock.calls[0]?.[2]).toEqual({ operationKeys: [key] });
    expect.soft(screen.ids()).toEqual([id]);
    await screen.render({ serverMessages: [row({ id: 'own', key })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('R7: after unknown then a new key, onOutcomeUnknown lists both keys in the order sent', async () => {
    const screen = openScreen();
    const id = await screen.send(TEXT, 'unknown');
    await screen.press(id, 'lost', true);
    const firstKey = keyOf(screen.calls[0]);
    const secondKey = keyOf(screen.calls[1]);
    await tick(50);
    expect.soft(secondKey).not.toBe(firstKey);
    expect.soft(screen.onOutcomeUnknown).toHaveBeenCalledTimes(2);
    const infos = screen.onOutcomeUnknown.mock.calls.map((call) => call[2]);
    expect.soft(infos).toEqual([
      { operationKeys: [firstKey] },
      { operationKeys: [firstKey, secondKey] },
    ]);
    await screen.render({ serverMessages: [row({ id: 'own', key: firstKey })] });
    await tick(50);
    expect.soft(screen.ids()).toEqual([]);
  });

  it('S1: computeReconciliation has no content, timestamp or instanceId identifier', () => {
    const file = ts.createSourceFile('hook.ts', HOOK, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    let found: ts.FunctionDeclaration | undefined;
    const find = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'computeReconciliation') found = node;
      ts.forEachChild(node, find);
    };
    find(file);
    expect(found).toBeDefined();
    const names: string[] = [];
    if (found) {
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && ['content', 'timestamp', 'instanceId'].includes(node.text)) names.push(node.text);
        ts.forEachChild(node, visit);
      };
      visit(found);
    }
    expect(names).toEqual([]);
  });

  it('S2: only p and target read .content in the hook', () => {
    const file = ts.createSourceFile('hook.ts', HOOK, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const receivers = new Set<string>();
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'content') receivers.add(node.expression.getText());
      ts.forEachChild(node, visit);
    };
    visit(file);
    expect([...receivers].sort()).toEqual(['p', 'target']);
  });
});
