/**
 * Issue #4684 PR2 (design `design-4684-pr2-s16.md` v2 §5・§6 T-E4・T-H5): the detail screen
 * controller's `handlePromptRespond` (the PC `PromptPanel`, and the phone's `MobilePromptSheet` for a
 * prompt with no decision id) puts a new `operationKey` on its one `/prompt-response` request — two
 * presses are two keys, and the press after a failed press (a network failure, a 500, a 409
 * `SEND_OPERATION_IN_PROGRESS`) is a new key too (review b P2).
 *
 * Rows: the PC (no `instanceId`, as today) and the phone on another instance (`instanceId` sent).
 * Once the answer is posted every `/current-output` is answered 503, so only the handler moves the
 * card (harness of `tests/unit/prompt-response-outcome-3292/controller.test.tsx`).
 *
 * - Red before the fix (T-E4): the rows that read `operationKey`; T-H5's toast for the 409
 *   `SEND_OPERATION_IN_PROGRESS` (Q10).
 * - Green before the fix: one press is one fetch, also on a failure (I1); the body is today's apart
 *   from the key.
 *
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { Worktree } from '@/types/models';
import { SEND_OPERATION_KEY_PATTERN } from '@/types/send-operation-key';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
  usePathname: () => '/worktrees/wt-4684-ctl',
  useSearchParams: () => new URLSearchParams(),
}));

const { device } = vi.hoisted(() => ({ device: { mobile: false } }));
vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => device.mobile,
  MOBILE_BREAKPOINT: 768,
}));

vi.mock('@/contexts/SidebarContext', () => ({
  useSidebarContext: () => ({
    isOpen: true,
    width: 288,
    isMobileDrawerOpen: false,
    toggle: vi.fn(),
    setWidth: vi.fn(),
    openMobileDrawer: vi.fn(),
    closeMobileDrawer: vi.fn(),
  }),
}));

vi.mock('@/components/providers/WorktreesCacheProvider', () => ({
  useOptionalWorktreesCacheContext: () => null,
}));

const showToast = vi.fn();
vi.mock('@/components/common/Toast', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, useToast: () => ({ showToast }) };
});

import { useWorktreeDetailController } from '@/hooks/useWorktreeDetailController';

const WORKTREE_ID = 'wt-4684-ctl';

const WORKTREE = {
  id: WORKTREE_ID,
  name: 'fix/4684',
  path: '/path/to/wt',
  repositoryPath: '/path/to/repo',
  repositoryName: 'MyRepo',
  cliToolId: 'claude',
  selectedAgents: ['claude'],
  agentInstances: [
    { id: 'claude', cliTool: 'claude', alias: 'Claude', order: 0 },
    { id: 'claude-2', cliTool: 'claude', alias: 'Claude 2', order: 1 },
  ],
} as unknown as Worktree;

const PROMPT_PAYLOAD = {
  isRunning: true,
  isPromptWaiting: true,
  promptData: {
    type: 'multiple_choice',
    question: 'Do you want to proceed?',
    status: 'pending',
    options: [
      { number: 1, label: 'Yes', isDefault: true },
      { number: 2, label: 'No', isDefault: false },
    ],
  },
};

function jsonReply(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    url: '',
    headers: { get: (h: string) => (String(h).toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
  };
}

let postReplies: Array<() => Promise<unknown>> = [];
let posted: Array<{ url: string; body: Record<string, unknown> }> = [];

function arrange(): void {
  let answered = false;
  global.fetch = vi.fn((input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST' && url.includes('/prompt-response')) {
      posted.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      answered = true;
      const next = postReplies.shift();
      return next ? next() : Promise.resolve(jsonReply(200, { success: true }));
    }
    if (url.includes('/current-output')) {
      return answered ? Promise.resolve(jsonReply(503, {})) : Promise.resolve(jsonReply(200, PROMPT_PAYLOAD));
    }
    if (url.includes('/messages')) return Promise.resolve(jsonReply(200, []));
    if (url.includes('/auto-yes')) return Promise.resolve(jsonReply(200, { instances: {} }));
    if (url.includes('/api/worktrees/')) return Promise.resolve(jsonReply(200, WORKTREE));
    return Promise.resolve(jsonReply(404, {}));
  }) as unknown as typeof fetch;
}

type Device = 'pc' | 'phone on another instance';

async function renderController(on: Device) {
  device.mobile = on !== 'pc';
  if (on !== 'pc') window.localStorage.setItem(`activeInstanceId-${WORKTREE_ID}`, 'claude-2');
  arrange();
  const hook = renderHook(() => useWorktreeDetailController({ worktreeId: WORKTREE_ID }));
  await waitFor(() => expect(hook.result.current.state.prompt.visible).toBe(true));
  return hook;
}

async function press(hook: Awaited<ReturnType<typeof renderController>>): Promise<void> {
  await act(async () => {
    await hook.result.current.handlePromptRespond('1');
  });
}

const TODAYS_BODY: Record<Device, Record<string, unknown>> = {
  pc: { answer: '1', cliTool: 'claude', promptType: 'multiple_choice', defaultOptionNumber: 1 },
  'phone on another instance': { answer: '1', cliTool: 'claude', instanceId: 'claude-2', promptType: 'multiple_choice', defaultOptionNumber: 1 },
};

const DEVICES: readonly Device[] = ['pc', 'phone on another instance'];

beforeEach(() => {
  window.localStorage.clear();
  showToast.mockClear();
  postReplies = [];
  posted = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  device.mobile = false;
});

describe('[#4684 PR2 I1] T-E4: one press, one request, one new operationKey', () => {
  it.each(DEVICES)('%s: the body is today\'s plus a key of the agreed shape', async (on) => {
    const hook = await renderController(on);

    await press(hook);

    expect(posted.map((p) => p.url)).toEqual([`/api/worktrees/${WORKTREE_ID}/prompt-response`]);
    expect(posted[0].body).toEqual({ ...TODAYS_BODY[on], operationKey: expect.stringMatching(SEND_OPERATION_KEY_PATTERN) });
  });

  it.each(DEVICES)('%s: (control) today\'s fields are as before the key', async (on) => {
    const hook = await renderController(on);

    await press(hook);

    const { operationKey: _key, ...rest } = posted[0].body;
    expect(rest).toEqual(TODAYS_BODY[on]);
  });

  it.each(DEVICES)('%s: the same answer pressed twice is two requests with two keys', async (on) => {
    const hook = await renderController(on);

    await press(hook);
    await press(hook);

    const [a, b] = posted.map((p) => p.body);
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
  });

  it.each(DEVICES)('%s: one render\'s handlePromptRespond called twice (no render between) is two keys (review b P3-1)', async (on) => {
    const hook = await renderController(on);
    // The first render's function, kept: a key made per render (not per call) would be the same twice.
    const respond = hook.result.current.handlePromptRespond;

    await act(async () => {
      await respond('1');
      await respond('1');
    });

    const [a, b] = posted.map((p) => p.body);
    expect(posted).toHaveLength(2);
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
  });
});

const FAILED_PRESSES = [
  ['a network failure', () => Promise.reject(new Error('network down'))],
  ['a 500', () => Promise.resolve(jsonReply(500, { error: 'x' }))],
  ['a 409 SEND_OPERATION_IN_PROGRESS', () => Promise.resolve(jsonReply(409, { error: 'x', code: 'SEND_OPERATION_IN_PROGRESS', sendOutcome: 'unknown' }))],
] as const;

const FAILED_ROWS = DEVICES.flatMap((on) => FAILED_PRESSES.map(([failure, reply]) => [on, failure, reply] as const));

describe('[#4684 PR2 I1] T-E4: the press after a failed press carries a new key (review b P2)', () => {
  it.each(FAILED_ROWS)('%s, after %s: the next press is another request with another key, the same body', async (on, _failure, reply) => {
    postReplies = [reply];
    const hook = await renderController(on);

    await press(hook);
    await press(hook);

    const [a, b] = posted.map((p) => p.body);
    expect(a.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).toMatch(SEND_OPERATION_KEY_PATTERN);
    expect(b.operationKey).not.toBe(a.operationKey);
    const { operationKey: _a, ...restA } = a;
    const { operationKey: _b, ...restB } = b;
    expect(restB).toEqual(restA);
  });

  it.each(FAILED_ROWS)('%s, after %s: one press is one fetch (no resend of its own)', async (on, _failure, reply) => {
    postReplies = [reply];
    const hook = await renderController(on);

    await press(hook);

    expect(posted).toHaveLength(1);
  });
});

describe('[#4684 PR2 Q10] T-H5: the 409 SEND_OPERATION_IN_PROGRESS toast is "maybe part-way"', () => {
  it('the toast is promptResponse.partial, and the card stays', async () => {
    postReplies = [FAILED_PRESSES[2][1]];
    const hook = await renderController('pc');

    await press(hook);

    expect(showToast).toHaveBeenCalledWith('worktree.promptResponse.partial', 'warning');
    expect(hook.result.current.state.prompt.visible).toBe(true);
  });

  it('(control) a 500 is still "failed"', async () => {
    postReplies = [FAILED_PRESSES[1][1]];
    const hook = await renderController('pc');

    await press(hook);

    expect(showToast).toHaveBeenCalledWith('worktree.promptResponse.failed', 'error');
  });
});
