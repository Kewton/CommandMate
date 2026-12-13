/**
 * Issue #4398 (a1) — the Git pane's writes go through the page's gate (`fetchForHandoffPage` with the
 * press's token). Before, the five Git hooks (`useBranches`・`useChanges`・`useDangerZone`・
 * `useGitPaneNetworkOps`・`useStash`) sent their writes with a raw `fetch`: once another entry of the page
 * took a 401, a checkout, a commit, a reset, a push or a stash drop still left (and its failure was shown).
 *
 * The table: each of the 13 presses × the gate / the server's answer × inside a page or outside one.
 * Refused, nothing is sent and nothing happens (no failure, nothing reloaded as a success, the commit message
 * kept); allowed, the request is the one it was; an ordinary failure (500, no response) is told as before
 * (negative control); outside a page it is as before. Expectations: `./git-page-gate-4398.oracle.ts`.
 *
 * Positive control: before #4398 every `refuse` row is red (the write was sent and its answer shown).
 * 再指示 1: two more answers of the gate — `refuse-in-gate` (allowed at the press, the 401 taken just before
 * the request leaves: the gate's own refusal and the caller's catch) and `recreated-after-press` (the page
 * made again between the press and the request: the press's token decides, as 1c's T8) — and the flags
 * watched over every render of the press (a refused press moves none of them, not only its last value).
 * Both are made with the real gate: `fetchForHandoffPage` is wrapped only to make the event happen right
 * before it runs.
 *
 * The files under `src/hooks` matching /fetchForHandoffPage\(/ (the table contract's `writers`) are pinned
 * below against the oracle's `HOOK_GATE_WRITERS`: page-owned-reads, useBranches, useChanges, useDangerZone,
 * useDirectInput, useFileOperations, useFileSearch, useGitPaneNetworkOps, useInlinedHtmlImages,
 * useSpecialKeys, useSplitMessages, useStash, useTerminalPanePolling, useWorktreeDetailController.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

/** What happens right before the page's gate runs (the row's event between the press and the request). */
const gateEvent = vi.hoisted(() => ({ before: null as null | (() => void) }));
vi.mock('@/lib/handoff/page-owner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/page-owner')>();
  return {
    ...actual,
    fetchForHandoffPage: (...args: Parameters<typeof actual.fetchForHandoffPage>) => {
      const before = gateEvent.before;
      gateEvent.before = null;
      before?.();
      return actual.fetchForHandoffPage(...args);
    },
  };
});
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useBranches } from '@/hooks/useBranches';
import { useChanges } from '@/hooks/useChanges';
import { useDangerZone } from '@/hooks/useDangerZone';
import { useGitPaneNetworkOps } from '@/hooks/useGitPaneNetworkOps';
import { useStash } from '@/hooks/useStash';
import { HandoffPageOwnerContext } from '@/hooks/useHandoffPageOwner';
import { resetHandoffStoreForTests } from '@/lib/handoff/close-rule';
import {
  beginHandoffPageRequest,
  registerHandoffPage,
  reportHandoffPageResponse,
  resetHandoffRegistryForTests,
  unregisterHandoffPage,
  type HandoffPageRegistration,
} from '@/lib/handoff/page-registration';
import type { HandoffPageOwner } from '@/lib/handoff/page-owner';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import {
  GATE_WORKTREE as W,
  GATED_WRITE_SITES,
  GIT_WRITES,
  HOOK_GATE_WRITERS,
  REFUSED_ANSWERS,
  TYPED_COMMIT_MESSAGE,
  gitPageGateOracle,
  type GateAnswer,
  type GitGateObservation,
  type GitWrite,
  type PagePlace,
  type SentWrite,
} from './git-page-gate-4398.oracle';

const ROOT = join(__dirname, '..', '..', '..');

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const settle = () => act(async () => new Promise<void>((done) => setTimeout(done, 0)));

/** The fetch the rows run against: reads answer normally; a write answers as the row asks. */
function installFetch(answer: GateAnswer) {
  const sent: SentWrite[] = [];
  const reads: string[] = [];
  global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      reads.push(url);
      if (url.includes('/git/branches')) return json(200, { branches: [] });
      if (url.includes('/git/stash')) return json(200, { stashes: [] });
      if (url.includes('/git/staged')) return json(200, { staged: [], unstaged: [], untracked: [] });
      return json(200, {});
    }
    const headers = new Headers(init?.headers);
    sent.push({
      url,
      method,
      contentType: headers.get('Content-Type'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    });
    if (answer === 'no-response') throw new TypeError('Failed to fetch');
    if (answer === '500') return json(500, { error: 'boom' });
    return json(200, { success: true });
  }) as unknown as typeof fetch;
  return { sent, reads };
}

interface Pressed {
  /** The hook's flags as each render showed them (busy・committing・progress・errors・the message). */
  history: string[];
  failed: () => boolean;
  /** The success's reload, beside the hook's own list re-read (counted from the reads). */
  cascaded: () => boolean;
  commitMessage: () => string | null;
  press: () => Promise<unknown> | void;
  /** The list read the hook re-reads after a success (none: the cascade alone says it). */
  listRead: string | null;
}

/** Draws the row's hook (under the page's holder, or outside any page) and returns its press. */
function draw(write: GitWrite, owner: HandoffPageOwner | null): Pressed {
  const cascade = vi.fn(async () => undefined);
  const history: string[] = [];
  const seen = <R,>(result: R, flags: (r: R) => unknown[]): R => {
    history.push(JSON.stringify(flags(result)));
    return result;
  };
  const wrapper = ({ children }: { children?: React.ReactNode }) =>
    owner ? <HandoffPageOwnerContext.Provider value={owner}>{children}</HandoffPageOwnerContext.Provider> : <>{children}</>;
  const called = () => cascade.mock.calls.length > 0;
  switch (write) {
    case 'checkout':
    case 'branch-create':
    case 'branch-delete': {
      const { result } = renderHook(
        () => seen(useBranches(W, { onCheckoutCascade: cascade }), (r) => [r.branchBusy, r.branchActionError]),
        { wrapper },
      );
      return {
        history,
        failed: () => result.current.branchActionError !== null,
        cascaded: called,
        commitMessage: () => null,
        listRead: '/git/branches',
        press: () =>
          write === 'checkout'
            ? result.current.handleCheckout({ name: 'feat-x' } as never, false)
            : write === 'branch-create'
              ? result.current.handleBranchCreate('feat-y', 'main')
              : result.current.handleBranchDelete('old', true),
      };
    }
    case 'stage':
    case 'unstage':
    case 'commit': {
      const { result } = renderHook(
        () =>
          seen(useChanges(W, { onWorkingDiff: () => undefined, onCommitted: cascade }), (r) => [
            r.opBusy,
            r.committing,
            r.stagedError,
            r.changesCommitError,
            r.commitMessage,
            r.amend,
          ]),
        { wrapper },
      );
      if (write === 'commit') act(() => result.current.setCommitMessage(TYPED_COMMIT_MESSAGE));
      return {
        history,
        failed: () => (write === 'commit' ? result.current.changesCommitError : result.current.stagedError) !== null,
        cascaded: called,
        commitMessage: () => (write === 'commit' ? result.current.commitMessage : null),
        listRead: write === 'commit' ? null : '/git/staged',
        press: () =>
          write === 'commit'
            ? result.current.commit()
            : write === 'stage'
              ? result.current.handleStage('a.ts')
              : result.current.handleUnstage('a.ts'),
      };
    }
    case 'reset':
    case 'revert': {
      const { result } = renderHook(
        () =>
          seen(useDangerZone(W, { onHeadMoved: cascade }), (r) => [r.dangerBusy, r.dangerActionError, r.dangerConflictNotice]),
        { wrapper },
      );
      return {
        history,
        failed: () => result.current.dangerActionError !== null,
        cascaded: called,
        commitMessage: () => null,
        listRead: null,
        press: () =>
          write === 'reset' ? result.current.handleReset('abc123', 'hard', 'main') : result.current.handleRevert('abc123', false),
      };
    }
    case 'network-push': {
      const { result } = renderHook(
        () =>
          seen(useGitPaneNetworkOps(W, { onCascade: cascade }), (r) => [
            r.operation,
            r.progressState,
            r.error,
            r.errorReason,
            r.conflict,
            r.conflictFiles,
          ]),
        { wrapper },
      );
      return {
        history,
        failed: () => result.current.progressState === 'error',
        cascaded: called,
        commitMessage: () => null,
        listRead: null,
        press: () => result.current.runPush({ remote: 'origin', branch: 'main', forceWithLease: true }),
      };
    }
    default: {
      const { result } = renderHook(
        () => seen(useStash(W, { onStashMutated: cascade }), (r) => [r.stashBusy, r.stashActionError, r.stashConflictNotice]),
        { wrapper },
      );
      return {
        history,
        failed: () => result.current.stashActionError !== null,
        cascaded: called,
        commitMessage: () => null,
        listRead: null,
        press: () =>
          write === 'stash-push'
            ? result.current.handleStashPush('wip', true)
            : write === 'stash-pop'
              ? result.current.handleStashPop(1)
              : write === 'stash-apply'
                ? result.current.handleStashApply(1)
                : result.current.handleStashDrop(1),
      };
    }
  }
}

/** Another entry of the page takes a 401: the page may not start anything new. */
function lapse(registration: HandoffPageRegistration): void {
  act(() => {
    reportHandoffPageResponse(beginHandoffPageRequest(registration), { status: 401 });
  });
}

async function runRow(row: { write: GitWrite; gate: GateAnswer; place: PagePlace }): Promise<GitGateObservation> {
  const { sent, reads } = installFetch(row.gate);
  const registration = row.place === 'page' ? registerHandoffPage(W) : null;
  // The page's holder: a stable object whose `current` names the registration the page holds now.
  const owner: { current: HandoffPageRegistration | null } | null = registration ? { current: registration } : null;
  const hook = draw(row.write, owner);
  await settle();
  if (row.gate === 'refuse' && registration) lapse(registration);
  if (row.gate === 'refuse-in-gate' && registration) {
    // Allowed at the press; another entry's 401 is taken right before the request leaves.
    gateEvent.before = () => reportHandoffPageResponse(beginHandoffPageRequest(registration), { status: 401 });
  }
  if (row.gate === 'recreated-after-press' && registration && owner) {
    // After the press, before the request: the page is made again (its holder names a new registration).
    gateEvent.before = () => {
      unregisterHandoffPage(registration);
      owner.current = registerHandoffPage(W);
    };
  }
  const readsBefore = reads.length;
  const before = hook.history[hook.history.length - 1];
  const rendersBefore = hook.history.length;
  // The press's synchronous part renders on its own (its busy flag shows), then the request settles.
  let pressing: Promise<unknown> | void = undefined;
  act(() => {
    pressing = hook.press();
  });
  await act(async () => {
    await pressing;
  });
  await settle();
  await settle();
  const listReadAgain = hook.listRead !== null && reads.slice(readsBefore).some((url) => url.includes(hook.listRead!));
  return {
    sent,
    failed: hook.failed(),
    reloaded: hook.cascaded() || listReadAgain,
    commitMessage: hook.commitMessage(),
    touched: hook.history.slice(rendersBefore).some((flags) => flags !== before),
  };
}

beforeEach(() => {
  gateEvent.before = null;
  resetHandoffRegistryForTests();
  resetHandoffStoreForTests();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetHandoffStoreForTests();
  resetHandoffRegistryForTests();
});

defineTableTest<GitGateObservation>({
  name: '[#4398 a1] a Git write of the page goes through its gate',
  axes: {
    write: { values: GIT_WRITES, neutral: 'checkout' },
    gate: { values: ['allow', 'refuse', 'refuse-in-gate', 'recreated-after-press', '500', 'no-response'], neutral: 'allow' },
    place: {
      values: ['page', 'outside'],
      neutral: 'page',
      alike: [{ value: 'outside', reason: '陰性対照: ページの外（owner なし）は口が無く、今までどおり（許された行と同じ答え）' }],
    },
  },
  exclude: [
    {
      when: (row) => row.place === 'outside' && REFUSED_ANSWERS.includes(row.gate as GateAnswer),
      reason: 'ページの外には口も登録も無く、拒否・作り直しが起きない',
    },
  ],
  oracle: gitPageGateOracle,
  run: (row: TableRow) => runRow(row as { write: GitWrite; gate: GateAnswer; place: PagePlace }),
});

describe('[#4398 a1] around the table', () => {
  it('the network fetch and pull (the same call site as push) are not sent once refused', async () => {
    const { sent } = installFetch('allow');
    const registration = registerHandoffPage(W);
    const cascade = vi.fn();
    const wrapper = ({ children }: { children?: React.ReactNode }) => (
      <HandoffPageOwnerContext.Provider value={{ current: registration }}>{children}</HandoffPageOwnerContext.Provider>
    );
    const { result } = renderHook(() => useGitPaneNetworkOps(W, { onCascade: cascade }), { wrapper });
    lapse(registration);
    await act(async () => {
      await result.current.runFetch({ prune: true });
      await result.current.runPull({ rebase: true });
    });
    expect(sent).toEqual([]);
    expect(result.current.progressState).toBe('idle');
    expect(cascade).not.toHaveBeenCalled();
  });

  it('commit and push: refused (at the press or in the gate) pushes nothing; allowed, it pushes once', async () => {
    const pushes: Record<string, number> = {};
    for (const gate of ['allow', 'refuse', 'refuse-in-gate'] as const) {
      installFetch('allow');
      resetHandoffRegistryForTests();
      const registration = registerHandoffPage(W);
      const wrapper = ({ children }: { children?: React.ReactNode }) => (
        <HandoffPageOwnerContext.Provider value={{ current: registration }}>{children}</HandoffPageOwnerContext.Provider>
      );
      const { result, unmount } = renderHook(
        () => useChanges(W, { onWorkingDiff: () => undefined, onCommitted: async () => undefined }),
        { wrapper },
      );
      act(() => result.current.setCommitMessage(TYPED_COMMIT_MESSAGE));
      await settle();
      if (gate === 'refuse') lapse(registration);
      if (gate === 'refuse-in-gate') {
        gateEvent.before = () => reportHandoffPageResponse(beginHandoffPageRequest(registration), { status: 401 });
      }
      const push = vi.fn(async () => undefined);
      await act(async () => {
        await result.current.commitAndPush(push);
      });
      pushes[gate] = push.mock.calls.length;
      expect(result.current.changesCommitError).toBeNull();
      unmount();
    }
    expect(pushes).toEqual({ allow: 1, refuse: 0, 'refuse-in-gate': 0 });
  });

  it('a refused press keeps the failure the person already sees (nothing is touched)', async () => {
    const first = installFetch('500');
    const registration = registerHandoffPage(W);
    const wrapper = ({ children }: { children?: React.ReactNode }) => (
      <HandoffPageOwnerContext.Provider value={{ current: registration }}>{children}</HandoffPageOwnerContext.Provider>
    );
    const { result } = renderHook(() => useDangerZone(W, { onHeadMoved: async () => undefined }), { wrapper });
    await act(async () => {
      await result.current.handleReset('abc123', 'hard', 'main');
    });
    expect(first.sent).toHaveLength(1);
    expect(result.current.dangerActionError).toBe('boom');
    lapse(registration);
    await act(async () => {
      await result.current.handleRevert('abc123', false);
    });
    expect(first.sent).toHaveLength(1);
    expect(result.current.dangerActionError).toBe('boom');
    expect(result.current.dangerBusy).toBe(false);
  });

  it('writers: the files under src/hooks matching /fetchForHandoffPage\\(/ are the oracle’s list', () => {
    const dir = join(ROOT, 'src/hooks');
    const found = readdirSync(dir)
      .filter((name) => /\.(ts|tsx)$/.test(name) && /fetchForHandoffPage\(/.test(readFileSync(join(dir, name), 'utf8')))
      .sort();
    expect(found).toEqual([...HOOK_GATE_WRITERS].sort());
  });

  it('the Git hooks’ write call sites through the gate are the oracle’s count (no raw fetch write left)', () => {
    const counts: Record<string, number> = {};
    for (const name of Object.keys(GATED_WRITE_SITES)) {
      const code = readFileSync(join(ROOT, 'src/hooks', name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      counts[name] = (code.match(/\bfetchForHandoffPage\s*\(/g) ?? []).length;
    }
    expect(counts).toEqual(GATED_WRITE_SITES);
  });
});
