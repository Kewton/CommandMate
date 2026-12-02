/**
 * Issue #4684 PR2 (design `design-4684-pr2-s16.md` v2 §5・§6 T-E7・T-H4): `PlanReviewControls`'s `post`
 * puts a new `operationKey` on its one `/prompt-response` request — two presses are two keys, and the
 * press after a failed press (a network failure, a 500, a 409 `SEND_OPERATION_IN_PROGRESS`) is a new
 * key too (review b P2, E14・E23). The builder (`buildPlanReviewRequestBody`) makes no key (§5).
 *
 * Every row runs for the primary instance (no `instanceId`) and for another instance, and for the two
 * actions that post (`comment`, `approve` through its confirmation).
 *
 * - Red before the fix (T-E7): the rows that read `operationKey`.
 * - Green before the fix: one press is one fetch, also on a failure (I1); the body is today's apart
 *   from the key; a replayed refusal shows its reason as the first answer would (T-H4); the builder
 *   puts no key in.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PlanReviewControls, buildPlanReviewRequestBody } from '@/components/worktree/PlanReviewControls';
import { SEND_OPERATION_KEY_PATTERN } from '@/types/send-operation-key';

const WORKTREE_ID = 'wt-4684-plan';
const URL = `/api/worktrees/${WORKTREE_ID}/prompt-response`;

let fetchMock: ReturnType<typeof vi.fn>;

function bodies(): Record<string, unknown>[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url) === URL)
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
}

const ok = (body: Record<string, unknown> = { success: true }) => ({ ok: true, status: 200, json: async () => body }) as Response;

const INSTANCES = [
  ['the primary instance', undefined],
  ['another instance', 'command-code-2'],
] as const;

type Action = 'comment' | 'approve';
const ACTIONS: readonly Action[] = ['comment', 'approve'];

/** Press the action once, as a person does; wait until its request settled (the buttons are back). */
async function press(action: Action): Promise<void> {
  const before = bodies().length;
  if (action === 'comment') {
    fireEvent.change(screen.getByTestId('plan-review-comment-input'), { target: { value: 'テストを先に書いて' } });
    fireEvent.click(screen.getByTestId('plan-review-comment'));
  } else {
    fireEvent.click(screen.getByTestId('plan-review-approve'));
    fireEvent.click(screen.getByTestId('plan-review-approve-confirm-yes'));
  }
  await waitFor(() => expect(bodies()).toHaveLength(before + 1));
  await waitFor(() => expect(screen.getByTestId('plan-review-submit')).not.toBeDisabled());
  await act(async () => { await Promise.resolve(); });
}

function renderControls(instanceId: string | undefined) {
  return render(<PlanReviewControls worktreeId={WORKTREE_ID} cliToolId="command-code" instanceId={instanceId} />);
}

const ROWS = INSTANCES.flatMap(([instance, instanceId]) => ACTIONS.map((action) => [instance, action, instanceId] as const));

beforeEach(() => {
  fetchMock = vi.fn(async () => ok());
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('[#4684 PR2 I1] T-E7: one press, one request, one new operationKey', () => {
  it.each(ROWS)('%s, %s: the body is today\'s plus a key of the agreed shape', async (_instance, action, instanceId) => {
    renderControls(instanceId);

    await press(action);

    expect(bodies()[0]).toEqual({
      ...buildPlanReviewRequestBody(action, 'command-code', action === 'comment' ? 'テストを先に書いて' : '', instanceId),
      operationKey: expect.stringMatching(SEND_OPERATION_KEY_PATTERN),
    });
  });

  it.each(ROWS)('%s, %s: the same action pressed twice is two requests with two keys', async (_instance, action, instanceId) => {
    renderControls(instanceId);

    await press(action);
    await press(action);

    const [a, b] = bodies();
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
  });
});

const FAILED_PRESSES = [
  ['a network failure', () => fetchMock.mockRejectedValueOnce(new Error('network down'))],
  ['a 500', () => fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: 'x' }) } as Response)],
  ['a 409 SEND_OPERATION_IN_PROGRESS', () => fetchMock.mockResolvedValueOnce({
    ok: false,
    status: 409,
    json: async () => ({ error: 'x', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' }),
  } as Response)],
] as const;

const FAILED_ROWS = ROWS.flatMap(([instance, action, instanceId]) =>
  FAILED_PRESSES.map(([failure, arm]) => [instance, action, failure, instanceId, arm] as const));

describe('[#4684 PR2 I1] T-E7: the press after a failed press carries a new key (review b P2)', () => {
  it.each(FAILED_ROWS)('%s, %s, after %s: the next press is another request with another key, the same body', async (_instance, action, _failure, instanceId, arm) => {
    arm();
    renderControls(instanceId);

    await press(action);
    await press(action);

    const [a, b] = bodies();
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
    const { operationKey: _a, ...restA } = a;
    const { operationKey: _b, ...restB } = b;
    expect(restB).toEqual(restA);
  });

  it.each(FAILED_ROWS)('%s, %s, after %s: one press is one fetch (no resend of its own)', async (_instance, action, _failure, instanceId, arm) => {
    arm();
    renderControls(instanceId);

    await press(action);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('[#4684 PR2 §4] T-H4: a replayed answer is shown as the first one (negative control)', () => {
  it('a replayed refusal (200 success:false reason, replayed) shows its reason as today', async () => {
    fetchMock.mockResolvedValueOnce(ok({ success: false, reason: 'plan_review_busy', message: 'busy now', answer: '', replayed: true }));
    renderControls(undefined);

    await press('approve');

    expect(await screen.findByTestId('plan-review-error')).toHaveTextContent('worktree.planReview.refusal.busy');
  });

  it('a replayed success (200 success:true, replayed) clears the comment and calls onKeysSent', async () => {
    fetchMock.mockResolvedValueOnce(ok({ success: true, replayed: true }));
    const onKeysSent = vi.fn();
    render(<PlanReviewControls worktreeId={WORKTREE_ID} cliToolId="command-code" onKeysSent={onKeysSent} />);

    await press('comment');

    await waitFor(() => expect(onKeysSent).toHaveBeenCalledTimes(1));
    expect((screen.getByTestId('plan-review-comment-input') as HTMLTextAreaElement).value).toBe('');
    expect(screen.queryByTestId('plan-review-error')).not.toBeInTheDocument();
  });

  it('(control) the builder puts no key in: the key is the sending function\'s (§5)', () => {
    expect(buildPlanReviewRequestBody('approve', 'command-code', '', 'command-code-2')).not.toHaveProperty('operationKey');
  });
});
