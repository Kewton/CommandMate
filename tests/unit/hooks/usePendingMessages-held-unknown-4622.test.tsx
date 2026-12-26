/**
 * Issue #4622 — a row whose outcome is unknown, retried (confirmed) while the tile's gate holds its To.
 *
 * Item 1. `dispatchSend`'s branch for a gate's "not sent" answer (`isSendHeldByGate(result)`) used to turn the
 * row into `sending` + `gateHeld` whatever it was before, and `computeReconciliation` leaves `gateHeld` rows out:
 * the first attempt — which may have arrived — lost its reconciliation. Its echo arriving later confirmed
 * nothing, and the [retry] after the gate opened sent the same text to the same To a second time. Now the row
 * that was `unknown` stays `unknown` (with the first attempt's operation keys) and is drawn as held; an
 * ordinary failure held is as before (the negative control: not widened to `unknown`).
 *
 * Item 2. The static count of the page's sends (`send-choke-point-static-4604.test.ts`) misses four shapes
 * (MS3・MS4・an alias of the pane layer・`postThroughGate` POSTing before `checkGate`); each, applied to a copy of
 * `src/` as a string, must be found — and an empty scan must not read as clean.
 *
 * The expectations are `./usePendingMessages-held-unknown-4622.oracle.ts` (no `src/` import there).
 * The files under `src/` matching /isSendHeldByGate\(/: `usePendingMessages.ts` (pinned below).
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  usePendingMessages,
  isSendOutcomeUnknown,
  SEND_HELD_BY_GATE,
  type OptimisticSendOptions,
} from '@/hooks/usePendingMessages';
import { ApiError } from '@/lib/api-client';
import type { ChatMessage } from '@/types/models';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  heldUnknownOracle,
  staticMutantOracle,
  HELD_BY_GATE_READERS,
  type HeldUnknownObservation,
  type PrevOutcome,
  type StaticMutant,
} from './usePendingMessages-held-unknown-4622.oracle';
import { applySenderMutant, readSrcFiles, scanSenderShapes } from '../components/send-choke-point-scan-4622';

const ROOT = join(__dirname, '..', '..', '..');
const TO_X: OptimisticSendOptions = { cliToolId: 'codex', instanceId: 'codex-2' };
const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

type Answer = 'created' | 'unknown' | 'not_sent' | 'failed';

/** The tile's gate in front of `POST /send`: while held nothing is POSTed; otherwise each POST takes the next answer. */
function gatedSend() {
  const state = { held: false, posts: 0, keys: [] as Array<string | undefined>, answers: [] as Answer[] };
  const sendFn = vi.fn(async (_content: string, options?: OptimisticSendOptions) => {
    if (state.held) return SEND_HELD_BY_GATE;
    state.posts += 1;
    state.keys.push(options?.operationKey);
    const answer = state.answers.shift() ?? 'created';
    if (answer === 'unknown') throw new ApiError('Failed to fetch', 0, undefined, 'network');
    if (answer === 'not_sent') throw new ApiError('prompt waiting', 409, { error: 'x', sendOutcome: 'not_sent' });
    if (answer === 'failed') throw new Error('boom');
    return {};
  });
  return { state, sendFn };
}

const echo = (id: string, key?: string): ChatMessage => ({
  id,
  worktreeId: 'w1',
  role: 'user',
  content: 'hello',
  timestamp: new Date(Date.now() + 1000),
  messageType: 'normal',
  archived: false,
  ...(key === undefined ? {} : { operationKeys: [key] }),
});

interface Props {
  serverMessages: ChatMessage[];
  timeoutMs: number;
}

function renderGated(sendFn: ReturnType<typeof gatedSend>['sendFn']) {
  return renderHook(
    ({ serverMessages, timeoutMs }: Props) =>
      usePendingMessages({ worktreeId: 'w1', serverMessages, sendFn, timeoutMs, isOutcomeUnknown: isSendOutcomeUnknown }),
    { initialProps: { serverMessages: [], timeoutMs: 20 } as Props },
  );
}

const FIRST: Record<PrevOutcome, Answer> = {
  sent: 'created', // answered 201, then its clock ran out with no echo: `error` (accepted)
  unknown: 'unknown',
  not_sent: 'not_sent',
  failed: 'failed',
  'held-unknown': 'unknown',
};

afterEach(() => cleanup());

async function runRow(row: { prev: PrevOutcome; held: boolean; echo: boolean }): Promise<HeldUnknownObservation> {
  const { state, sendFn } = gatedSend();
  const hook = renderGated(sendFn);
  state.answers = [FIRST[row.prev]];
  act(() => hook.result.current.sendOptimistic('hello', TO_X));
  await wait(60);
  const id = hook.result.current.pending[0]?.tempId ?? 'no row';
  expect(hook.result.current.pending[0]?.status).toBe(row.prev === 'sent' || row.prev === 'not_sent' || row.prev === 'failed' ? 'error' : 'unknown');
  if (row.prev === 'held-unknown') {
    state.held = true;
    act(() => hook.result.current.retry(id, { confirmedResend: true }));
    await wait(5);
  }
  hook.rerender({ serverMessages: [], timeoutMs: 60_000 });
  state.held = row.held;
  state.answers = ['created'];
  // The person's retry: confirmed for an `unknown` row (its question), the plain [retry] otherwise (a held row's).
  act(() => hook.result.current.retry(id, row.prev === 'unknown' ? { confirmedResend: true } : undefined));
  await wait(10);
  const p = hook.result.current.pending.find((cur) => cur.tempId === id);
  const shown = hook.result.current.messages.find((m) => m.id === id);
  const status = (p?.status ?? 'no row') as HeldUnknownObservation['status'];
  const display = (shown?.optimisticState ?? 'no row') as HeldUnknownObservation['display'];
  const gateHeld = p?.gateHeld === true;
  const postsAtHold = state.posts;
  if (row.echo) {
    const key = row.prev === 'failed' || row.prev === 'not_sent'
      ? (row.held ? undefined : state.keys[1])
      : state.keys[0];
    hook.rerender({ serverMessages: [echo('srv-1', key)], timeoutMs: 60_000 });
    await wait(10);
  }
  const reconciled = !hook.result.current.pending.some((cur) => cur.tempId === id);
  let postsAfterRetry: number | null = null;
  if (row.held) {
    state.held = false;
    state.answers = ['created'];
    act(() => hook.result.current.retry(id));
    await wait(10);
    postsAfterRetry = state.posts;
  }
  hook.unmount();
  return { status, display, gateHeld, postsAtHold, reconciled, postsAfterRetry };
}

defineTableTest<HeldUnknownObservation>({
  name: '[#4622 item 1] a retried row the gate holds keeps an unknown first attempt in reconciliation',
  axes: {
    prev: {
      values: ['failed', 'not_sent', 'sent', 'unknown', 'held-unknown'],
      neutral: 'failed',
      alike: [
        { value: 'not_sent', reason: '陰性対照: 送っていないと言われた失敗からの止めは今のまま（sending・held・照合の外）' },
        { value: 'held-unknown', reason: '止めの後の止めも unknown の答えと同じ（元の状態を保ち続ける）' },
      ],
    },
    held: { values: [false, true], neutral: false },
    echo: { values: [false, true], neutral: false },
  },
  oracle: heldUnknownOracle,
  run: (row: TableRow) => runRow(row as { prev: PrevOutcome; held: boolean; echo: boolean }),
});

defineTableTest<{ found: boolean }>({
  name: '[#4622 item 2] the static count finds each mutant of `src/` (given as strings) and an empty scan',
  axes: {
    mutant: { values: ['none', 'MS3', 'MS4', 'alias', 'checkGate-order', 'empty-scan'], neutral: 'none' },
  },
  oracle: staticMutantOracle,
  run: async (row: TableRow) => {
    const files = applySenderMutant(readSrcFiles(ROOT), (row as { mutant: StaticMutant }).mutant);
    const violations = scanSenderShapes(files);
    return { found: violations.length > 0 };
  },
});

describe('[#4622] around the table', () => {
  it('I4: two held unknown rows of the same text take one echo each, never the same one twice', async () => {
    const { state, sendFn } = gatedSend();
    const hook = renderGated(sendFn);
    state.answers = ['unknown', 'unknown'];
    act(() => hook.result.current.sendOptimistic('hello', TO_X));
    act(() => hook.result.current.sendOptimistic('hello', TO_X));
    await wait(30);
    const ids = hook.result.current.pending.map((p) => p.tempId);
    expect(hook.result.current.pending.map((p) => p.status)).toEqual(['unknown', 'unknown']);
    hook.rerender({ serverMessages: [], timeoutMs: 60_000 });
    state.held = true;
    for (const id of ids) act(() => hook.result.current.retry(id, { confirmedResend: true }));
    await wait(10);
    expect(state.posts).toBe(2);
    hook.rerender({ serverMessages: [echo('srv-1', state.keys[0])], timeoutMs: 60_000 });
    await wait(10);
    expect(hook.result.current.pending).toHaveLength(1);
    // The same echo again (a refetch) confirms nothing more.
    hook.rerender({ serverMessages: [echo('srv-1', state.keys[0])], timeoutMs: 60_000 });
    await wait(10);
    expect(hook.result.current.pending).toHaveLength(1);
    hook.rerender({ serverMessages: [echo('srv-1', state.keys[0]), echo('srv-2', state.keys[1])], timeoutMs: 60_000 });
    await wait(10);
    expect(hook.result.current.pending).toHaveLength(0);
    expect(state.posts).toBe(2);
  });

  it('A1: of two unknown rows, the older one — held on its confirmed resend — is ended by its own message', async () => {
    const { state, sendFn } = gatedSend();
    const hook = renderGated(sendFn);
    state.answers = ['unknown'];
    act(() => hook.result.current.sendOptimistic('hello', TO_X));
    await wait(15);
    state.answers = ['unknown'];
    act(() => hook.result.current.sendOptimistic('hello', TO_X));
    await wait(15);
    const [older, newer] = hook.result.current.pending.map((p) => p.tempId);
    expect(hook.result.current.pending.map((p) => p.status)).toEqual(['unknown', 'unknown']);
    hook.rerender({ serverMessages: [], timeoutMs: 60_000 });
    await wait(5);
    state.held = true;
    act(() => hook.result.current.retry(older!, { confirmedResend: true }));
    await wait(10);
    hook.rerender({ serverMessages: [echo('srv-1', state.keys[0])], timeoutMs: 60_000 });
    await wait(10);
    expect(hook.result.current.pending.map((p) => p.tempId)).toEqual([newer]);
    expect(state.posts).toBe(2);
  });

  it('A1: of two unknown rows, the newer one is ended by its own message, while the older held one stays', async () => {
    const { state, sendFn } = gatedSend();
    const hook = renderGated(sendFn);
    state.answers = ['unknown'];
    act(() => hook.result.current.sendOptimistic('hello', TO_X));
    await wait(15);
    state.answers = ['unknown'];
    act(() => hook.result.current.sendOptimistic('hello', TO_X));
    await wait(15);
    const [older] = hook.result.current.pending.map((p) => p.tempId);
    expect(hook.result.current.pending.map((p) => p.status)).toEqual(['unknown', 'unknown']);
    hook.rerender({ serverMessages: [], timeoutMs: 60_000 });
    await wait(5);
    state.held = true;
    act(() => hook.result.current.retry(older!, { confirmedResend: true }));
    await wait(10);
    hook.rerender({ serverMessages: [echo('srv-1', state.keys[1])], timeoutMs: 60_000 });
    await wait(10);
    expect(hook.result.current.pending.map((p) => p.tempId)).toEqual([older]);
    expect(state.posts).toBe(2);
  });

  it.each([
    ['unknown', 'unknown'],
    ['failed', 'sending'],
  ] as const)('H15: the held row\'s clock is stopped (prev=%s): long past a short timeout it stays held, never timed out', async (first, status) => {
    const { state, sendFn } = gatedSend();
    const hook = renderGated(sendFn);
    state.answers = [first];
    act(() => hook.result.current.sendOptimistic('hello', TO_X));
    await wait(30);
    const id = hook.result.current.pending[0]?.tempId ?? 'no row';
    // The retried attempt's clock is armed with the short timeout (20 ms) and the gate holds it.
    state.held = true;
    act(() => hook.result.current.retry(id, { confirmedResend: true }));
    await wait(5);
    expect(hook.result.current.pending[0]?.status).toBe(status);
    await wait(80);
    const p = hook.result.current.pending.find((cur) => cur.tempId === id);
    expect(p?.status).toBe(status);
    expect(p?.gateHeld).toBe(true);
    expect(hook.result.current.messages.find((m) => m.id === id)?.optimisticState).toBe('held');
    expect(state.posts).toBe(1);
    hook.unmount();
  });

  it('a held unknown row is discarded like an unknown one (its text is not handed back); a held failed row hands it back', async () => {
    for (const [first, handedBack] of [['unknown', undefined], ['failed', 'hello']] as const) {
      const { state, sendFn } = gatedSend();
      const hook = renderGated(sendFn);
      state.answers = [first];
      act(() => hook.result.current.sendOptimistic('hello', TO_X));
      await wait(30);
      const id = hook.result.current.pending[0]?.tempId ?? 'no row';
      state.held = true;
      act(() => hook.result.current.retry(id, { confirmedResend: true }));
      await wait(10);
      expect(hook.result.current.messages.find((m) => m.id === id)?.optimisticState).toBe('held');
      let returned: string | undefined = 'unset';
      act(() => {
        returned = hook.result.current.discard(id);
      });
      expect(returned).toBe(handedBack);
      hook.unmount();
    }
  });

  it('writers: the files under `src/` matching /isSendHeldByGate\\(/ are the pinned ones', () => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(name) && /isSendHeldByGate\(/.test(readFileSync(path, 'utf8'))) found.push(name);
      }
    };
    walk(join(ROOT, 'src'));
    expect(found).toEqual([...HELD_BY_GATE_READERS]);
  });
});
