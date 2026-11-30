/**
 * Issue #4684 PR1 (design v2 §5・§6 T-E2): `useSpecialKeys`'s returned function puts a new
 * `operationKey` on the one request of each call — so `C-c` pressed twice (two calls) is two keys
 * and both reach the pane, while a resend of one request by the network layer is the same body.
 *
 * Every row runs for the primary instance (no `instanceId`, #869) and for another instance (E1).
 *
 * - Red before the fix (T-E2): the rows that read `operationKey`.
 * - Green before the fix: one call is one fetch, also on a 500 and a network failure (I1).
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useSpecialKeys } from '@/hooks/useSpecialKeys';
import { SEND_OPERATION_KEY_PATTERN } from '@/types/send-operation-key';

const WORKTREE_ID = 'wt-4684-sk';

let fetchMock: ReturnType<typeof vi.fn>;

function bodies(): Record<string, unknown>[] {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
}

const INSTANCES = [
  ['the primary instance', undefined, undefined],
  ['the primary instance named (instanceId === cliToolId)', 'claude', undefined],
  ['another instance', 'claude-2', 'claude-2'],
] as const;

beforeEach(() => {
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true }) }) as Response);
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('[#4684 I1] T-E2: one call, one request, one new operationKey', () => {
  it.each(INSTANCES)('%s: the body is today\'s plus a key of the agreed shape', async (_name, instanceId, expected) => {
    const { result } = renderHook(() => useSpecialKeys(WORKTREE_ID, 'claude', instanceId));

    act(() => result.current(['C-c']));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    expect(fetchMock.mock.calls[0][0]).toBe(`/api/worktrees/${WORKTREE_ID}/special-keys`);
    expect(bodies()[0]).toEqual({
      cliToolId: 'claude',
      keys: ['C-c'],
      ...(expected ? { instanceId: expected } : {}),
      operationKey: expect.stringMatching(SEND_OPERATION_KEY_PATTERN),
    });
  });

  it.each(INSTANCES)('%s: the same [\'C-c\'] called twice is two requests with two keys', async (_name, instanceId) => {
    const { result } = renderHook(() => useSpecialKeys(WORKTREE_ID, 'claude', instanceId));

    act(() => result.current(['C-c']));
    act(() => result.current(['C-c']));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const [a, b] = bodies();
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
    expect([a.keys, b.keys]).toEqual([['C-c'], ['C-c']]);
  });

  it('the same hook across a re-render still makes a new key per call', async () => {
    const { result, rerender } = renderHook(() => useSpecialKeys(WORKTREE_ID, 'claude'));

    act(() => result.current(['Escape']));
    rerender();
    act(() => result.current(['Escape']));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const [a, b] = bodies();
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
  });
});

describe('[#4684 I1] one call is one fetch, also when it fails (negative control)', () => {
  it.each([
    ['a 500', () => fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: 'x' }) } as Response)],
    ['a network failure', () => fetchMock.mockRejectedValueOnce(new Error('network down'))],
  ] as const)('%s: no second request is sent for it', async (_name, arm) => {
    arm();
    const { result } = renderHook(() => useSpecialKeys(WORKTREE_ID, 'claude'));

    act(() => result.current(['C-c']));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// t3 (review b P2, E22; enabler-repro-4684-r1 §4 R8〜R10): a call after the first one's answer
// (or failure) has landed is a new key too — not only two calls in a row.
// ---------------------------------------------------------------------------

/** Let the first call's `.then` / `.catch` run before the next call. */
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

const LANDED_FIRSTS = [
  ['a network failure, after its .catch ran (R8)', () => fetchMock.mockRejectedValueOnce(new Error('network down')), true],
  ['a 200, after its .then ran (R9)', () => {}, false],
  ['a 500, after its .then ran (R10)', () => fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: 'x' }) } as Response), false],
] as const;

const LANDED_ROWS = INSTANCES.flatMap(([instance, instanceId]) =>
  LANDED_FIRSTS.map(([first, arm, logged]) => [instance, first, instanceId, arm, logged] as const));

describe('[#4684 I1] t3: the call after the first one landed carries a new key (E22)', () => {
  it.each(LANDED_ROWS)('%s, %s: the next call is another request with another key, the same keys', async (_instance, _first, instanceId, arm, logged) => {
    arm();
    const { result } = renderHook(() => useSpecialKeys(WORKTREE_ID, 'claude', instanceId));

    act(() => result.current(['C-c']));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await flush();
    if (logged) expect(console.error).toHaveBeenCalled();
    else expect(console.error).not.toHaveBeenCalled();

    act(() => result.current(['C-c']));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const [a, b] = bodies();
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
    expect(b.keys).toEqual(a.keys);
  });
});
