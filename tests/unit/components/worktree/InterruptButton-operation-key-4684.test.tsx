/**
 * Issue #4684 PR1 (design v2 §5・§6 T-E3・T-H2): `InterruptButton`'s `handleInterrupt` puts a new
 * `operationKey` on its one request — two presses (past the 1 s debounce) are two keys, and a resend
 * of one request by the network layer is the same body.
 *
 * Every row runs for the primary instance (`instanceId` prop omitted or `=== cliToolId`, the body names `'claude'`; #869/#901, #5041) and for another instance (E1).
 *
 * - Red before the fix (T-E3): the rows that read `operationKey`.
 * - Green before the fix: one press is one fetch, also on a 500 and a network failure (I1); a
 *   replayed 200 calls `onInterrupt` (T-H2); the debounce stays (a press within 1 s sends nothing).
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { InterruptButton } from '@/components/worktree/InterruptButton';
import { SEND_OPERATION_KEY_PATTERN } from '@/types/send-operation-key';

let fetchMock: ReturnType<typeof vi.fn>;
let now = 1_000_000;

function bodies(): Record<string, unknown>[] {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
}

const press = () => fireEvent.click(screen.getByTestId('interrupt-button'));

/** Wait for the press's request to settle (the button is enabled again). */
const settled = () => waitFor(() => expect(screen.getByTestId('interrupt-button')).not.toBeDisabled());

const INSTANCES = [
  ['the primary instance', undefined, 'claude'],
  ['the primary instance named (instanceId === cliToolId)', 'claude', 'claude'],
  ['another instance', 'claude-2', 'claude-2'],
] as const;

beforeEach(() => {
  now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true }) }) as Response);
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('[#4684 I1] T-E3: one press, one request, one new operationKey', () => {
  it.each(INSTANCES)('%s: the body is today\'s plus a key of the agreed shape', async (_name, instanceId, expected) => {
    render(<InterruptButton worktreeId="wt-4684" cliToolId="claude" instanceId={instanceId} />);

    press();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await settled();

    expect(fetchMock.mock.calls[0][0]).toBe('/api/worktrees/wt-4684/interrupt');
    expect(bodies()[0]).toEqual({
      cliToolId: 'claude',
      instanceId: expected,
      operationKey: expect.stringMatching(SEND_OPERATION_KEY_PATTERN),
    });
  });

  it.each(INSTANCES)('%s: two presses 1 s apart are two requests with two keys', async (_name, instanceId) => {
    render(<InterruptButton worktreeId="wt-4684" cliToolId="claude" instanceId={instanceId} />);

    press();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await settled();
    now += 1_000;
    press();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await settled();

    const [a, b] = bodies();
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
  });
});

describe('[#4684 I1] one press is one fetch (negative controls)', () => {
  it.each([
    ['a 500', () => fetchMock.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'x', json: async () => ({ error: 'x' }) } as Response)],
    ['a network failure', () => fetchMock.mockRejectedValueOnce(new Error('network down'))],
  ] as const)('%s: no second request is sent for it', async (_name, arm) => {
    arm();
    render(<InterruptButton worktreeId="wt-4684" cliToolId="claude" />);

    press();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await settled();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a second press within the 1 s debounce sends nothing, as today', async () => {
    render(<InterruptButton worktreeId="wt-4684" cliToolId="claude" />);

    press();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await settled();
    now += 999;
    press();
    await settled();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('[#4684 §4] T-H2: a replayed 200 is read as today (negative control)', () => {
  it('200 { success, message, interrupted, replayed: true } calls onInterrupt', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, message: 'Interrupt sent to 1 session(s)', interrupted: [], replayed: true }),
    } as Response);
    const onInterrupt = vi.fn();
    render(<InterruptButton worktreeId="wt-4684" cliToolId="claude" onInterrupt={onInterrupt} />);

    press();
    await waitFor(() => expect(onInterrupt).toHaveBeenCalledTimes(1));
  });

  it('409 SEND_OPERATION_IN_PROGRESS does not call onInterrupt (a failure, logged)', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      json: async () => ({ error: 'x', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' }),
    } as Response);
    const onInterrupt = vi.fn();
    render(<InterruptButton worktreeId="wt-4684" cliToolId="claude" onInterrupt={onInterrupt} />);

    press();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await settled();

    expect(onInterrupt).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// t3 (review b P2, E23; enabler-repro-4684-r1 §4 R5〜R7): the press after a failed press is a new key.
// ---------------------------------------------------------------------------

const FAILED_PRESSES = [
  ['a 500 (R5)', () => fetchMock.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'x', json: async () => ({ error: 'x' }) } as Response)],
  ['a network failure (R6)', () => fetchMock.mockRejectedValueOnce(new Error('network down'))],
  ['a 409 SEND_OPERATION_IN_PROGRESS (R7)', () => fetchMock.mockResolvedValueOnce({
    ok: false,
    status: 409,
    statusText: 'Conflict',
    json: async () => ({ error: 'x', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' }),
  } as Response)],
] as const;

const FAILED_PRESS_ROWS = INSTANCES.flatMap(([instance, instanceId]) =>
  FAILED_PRESSES.map(([failure, arm]) => [instance, failure, instanceId, arm] as const));

describe('[#4684 I1] t3: the press after a failed press carries a new key (E23)', () => {
  it.each(FAILED_PRESS_ROWS)('%s, after %s: the next press (1 s later) is another request with another key, the same body', async (_instance, _failure, instanceId, arm) => {
    arm();
    render(<InterruptButton worktreeId="wt-4684" cliToolId="claude" instanceId={instanceId} />);

    press();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await settled();
    now += 1_000;
    press();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await settled();

    const [a, b] = bodies();
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
    const { operationKey: _a, ...restA } = a;
    const { operationKey: _b, ...restB } = b;
    expect(restB).toEqual(restA);
  });
});
