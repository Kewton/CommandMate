/**
 * The decisions-waiting badge (Issue #4354 PR2, design `docs/design/mem-approval-4354.md` §4.1; the
 * person's decision of 12-06, Q1; PM Q3・Q4; the brief's I-W6・I-W8).
 *
 * - The words: 「承認待ち N・反映待ち R・許可 M」, 「（期限切れ K）」 only when K > 0, 「終わった許可 E・
 *   取り下げ W」 only when either is above 0, and the unknown's reason; ja and en from the real
 *   messages. The pill's text is the sum, `?` added when something is unknown (never 0).
 * - Where it leads (Q4): one branch → its screen; one repository → its screen; several → the first
 *   row's repository.
 * - I-W8: 0, loading, a failed read, a body of another shape (a test's mock answering every URL with
 *   `{ success: false, order: null }`, an older server) → no DOM at all, nothing thrown.
 * - The read rides the worktrees poll's beat, never sooner than 30 s after the last; outside the
 *   provider nothing is read.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ja from '../../../../locales/ja/common.json';
import en from '../../../../locales/en/common.json';

const locale = vi.hoisted(() => ({ current: 'ja' as 'ja' | 'en' }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock(() => locale.current);
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  usePathname: () => '/sessions',
  useSearchParams: () => new URLSearchParams(),
}));
const cache = vi.hoisted(() => ({ value: null as null | { worktrees: unknown[] } }));
vi.mock('@/components/providers/WorktreesCacheProvider', () => ({
  useOptionalWorktreesCacheContext: () => cache.value,
}));

import { DecisionWaitingPill, DecisionWaitingWords, decisionWaitingView } from '@/components/mem/DecisionWaitingBadge';
import { resetDecisionWaitingForTests } from '@/hooks/useDecisionWaiting';
import type { DecisionWaitingBody, DecisionWaitingRow } from '@/lib/promote/decision-counts';

type Waiting = { title: string; counts: string; expired: string; recent: string; ambiguous: string; unsettled: string };
const words = (lang: 'ja' | 'en') => (({ ja, en })[lang] as unknown as { mem: { decisions: { waiting: Waiting } } }).mem.decisions.waiting;
const fill = (template: string, values: Record<string, number>) => template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key]));
const t = (lang: 'ja' | 'en') => (key: string, values?: Record<string, string | number>) => {
  const leaf = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], { ja, en }[lang]);
  return fill(leaf as string, (values ?? {}) as Record<string, number>);
};

const ZERO = { pending: 0, recorded: 0, grants: 0, expiredGrants: 0, noDestination: 0, endedGrants: 0, withdrawnDecisions: 0 };
const row = (repositoryId: string, branch: string, counts: Partial<typeof ZERO> = { pending: 1 }, mode = 'on'): DecisionWaitingRow => ({
  repositoryId,
  repositoryName: repositoryId,
  branch,
  mode: mode as DecisionWaitingRow['mode'],
  approvable: mode === 'on',
  open: (counts.pending ?? 0) + (counts.grants ?? 0) + (counts.expiredGrants ?? 0) + (counts.noDestination ?? 0),
  ...ZERO,
  ...counts,
});
const body = (rows: DecisionWaitingRow[], totals: Partial<typeof ZERO>, unknown = { ambiguousBranches: 0, unsettledRepositories: 0 }): DecisionWaitingBody => ({
  ok: true,
  windowMs: 86_400_000,
  totals: { ...ZERO, ...totals },
  unknown,
  rows,
});

describe('the words and the pill (pure)', () => {
  it.each(['ja', 'en'] as const)('%s: counts; the expired and the ended parts only when above 0', (lang) => {
    const w = words(lang);
    const plain = decisionWaitingView(body([row('r', 'b')], { pending: 3, recorded: 1, grants: 2 }), t(lang));
    expect(plain).toEqual({
      href: '/repositories/r/mem/decisions?branch=b',
      text: '6',
      label: `${w.title}: ${fill(w.counts, { pending: 3, recorded: 1, grants: 2 })}`,
    });
    const full = decisionWaitingView(body([row('r', 'b')], { pending: 3, recorded: 1, grants: 2, expiredGrants: 1, endedGrants: 1, withdrawnDecisions: 2 }), t(lang));
    expect(full?.text).toBe('10');
    expect(full?.label).toBe(
      `${w.title}: ${fill(w.counts, { pending: 3, recorded: 1, grants: 2 })}${fill(w.expired, { expired: 1 })} / ${fill(w.recent, { ended: 1, withdrawn: 2 })}`
    );
  });

  it('noDestination alone is not on the badge (the decision screen shows it): nothing', () => {
    expect(decisionWaitingView(body([row('r', 'b', { noDestination: 2 })], { noDestination: 2 }), t('ja'))).toBeNull();
  });

  it('I-W6: unknown is "?" with its reason, never 0 — alone or beside counts', () => {
    const w = words('ja');
    const alone = decisionWaitingView(body([row('r', 'b', {}, 'ambiguous')], {}, { ambiguousBranches: 1, unsettledRepositories: 0 }), t('ja'));
    expect(alone).toEqual({ href: '/repositories/r/mem/decisions?branch=b', text: '?', label: `${w.title}: ${fill(w.ambiguous, { count: 1 })}` });
    const beside = decisionWaitingView(body([row('r', 'b')], { pending: 1 }, { ambiguousBranches: 0, unsettledRepositories: 2 }), t('ja'));
    expect(beside?.text).toBe('1?');
    expect(beside?.label).toContain(fill(w.unsettled, { count: 2 }));
    // No row to lead to: the repositories' list.
    expect(decisionWaitingView(body([], {}, { ambiguousBranches: 0, unsettledRepositories: 1 }), t('ja'))?.href).toBe('/repositories');
  });

  it('Q4: one branch → its screen; one repository → its screen; several repositories → the first row’s', () => {
    expect(decisionWaitingView(body([row('r', 'a'), row('r', 'b')], { pending: 2 }), t('ja'))?.href).toBe('/repositories/r/mem/decisions');
    expect(decisionWaitingView(body([row('p', 'a'), row('q', 'b')], { pending: 2 }), t('ja'))?.href).toBe('/repositories/p/mem/decisions');
    // An `off` row is not on the badge: it does not decide where the badge leads.
    expect(decisionWaitingView(body([row('o', 'x', { pending: 1 }, 'off'), row('r', 'b')], { pending: 1 }), t('ja'))?.href).toBe('/repositories/r/mem/decisions?branch=b');
    expect(decisionWaitingView(body([row('r', 'b')], { pending: 120 }), t('ja'))?.text).toBe('99+');
  });

  it.each([
    [
      'another repository’s row with noDestination only, then a pending row → the pending row’s branch',
      [row('a-repo', 'x', { noDestination: 1 }), row('b-repo', 'y', { pending: 1 })],
      { pending: 1, noDestination: 1 },
      '/repositories/b-repo/mem/decisions?branch=y',
    ],
    [
      'the same repository: a noDestination-only branch and a pending branch → straight to the pending branch',
      [row('r', 'a', { noDestination: 2 }), row('r', 'b', { pending: 1 })],
      { pending: 1, noDestination: 2 },
      '/repositories/r/mem/decisions?branch=b',
    ],
    [
      'an `on` row with noDestination only and an ambiguous row → the ambiguous row’s screen',
      [row('a-repo', 'x', { noDestination: 1 }), row('b-repo', 'z', {}, 'ambiguous')],
      { noDestination: 1 },
      '/repositories/b-repo/mem/decisions?branch=z',
    ],
  ] as const)('Q4 (r1 P2-1): %s', (_name, rows, totals, href) => {
    const unknown = rows.some((entry) => entry.mode === 'ambiguous') ? { ambiguousBranches: 1, unsettledRepositories: 0 } : undefined;
    const view = decisionWaitingView(body([...rows], totals, unknown), t('ja'));
    expect(view?.href).toBe(href);
    // The invariant: the screen it leads to holds a row the badge's number or its "?" counts.
    const led = rows.find((entry) => view?.href.startsWith(`/repositories/${entry.repositoryId}/`) && (view.href.includes('?branch=') ? view.href.endsWith(`?branch=${encodeURIComponent(entry.branch)}`) : true));
    expect(led && (led.mode === 'ambiguous' || (led.pending ?? 0) + (led.recorded ?? 0) + (led.grants ?? 0) + (led.expiredGrants ?? 0) + (led.endedGrants ?? 0) + (led.withdrawnDecisions ?? 0) > 0)).toBe(true);
  });

  it('Q4 (r1 P2-1): noDestination only → no badge (as before)', () => {
    expect(decisionWaitingView(body([row('a-repo', 'x', { noDestination: 1 }), row('b-repo', 'y', { noDestination: 1 })], { noDestination: 2 }), t('ja'))).toBeNull();
  });

  it('I-W8: no body, or all 0 → null', () => {
    expect(decisionWaitingView(null, t('ja'))).toBeNull();
    expect(decisionWaitingView(body([], {}), t('ja'))).toBeNull();
  });
});

describe('the pill and the drawer’s words (the hook’s read)', () => {
  let answer: () => Promise<unknown>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    locale.current = 'ja';
    resetDecisionWaitingForTests();
    cache.value = { worktrees: [] };
    answer = async () => ({ ok: true, status: 200, json: async () => body([row('r', 'b')], { pending: 2 }) });
    fetchMock = vi.fn(() => answer());
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetDecisionWaitingForTests();
  });

  it('a summary with counts: the pill links to the decision screen, the words beside it', async () => {
    render(
      <ul>
        <li>
          <DecisionWaitingPill />
        </li>
        <DecisionWaitingWords />
      </ul>
    );
    const pill = await screen.findByTestId('sidebar-decision-waiting');
    expect(pill.textContent).toBe('2');
    expect(pill.getAttribute('href')).toBe('/repositories/r/mem/decisions?branch=b');
    expect(pill.getAttribute('title')).toContain(fill(words('ja').counts, { pending: 2, recorded: 0, grants: 0 }));
    expect((await screen.findByTestId('sidebar-decision-waiting-words')).textContent).toBe(pill.getAttribute('title'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/mem/decisions/summary');
  });

  it.each([
    ['all 0', async () => ({ ok: true, status: 200, json: async () => body([], {}) })],
    ['another shape (a layout test’s mock)', async () => ({ ok: true, status: 200, json: async () => ({ success: false, order: null }) })],
    ['ok but totals missing', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, rows: [] }) })],
    ['a 500', async () => ({ ok: false, status: 500, json: async () => ({ ok: false, code: 'internal_error' }) })],
    ['a rejected fetch', async () => Promise.reject(new Error('offline'))],
    ['a body that is not JSON', async () => ({ ok: true, status: 200, json: async () => Promise.reject(new SyntaxError('x')) })],
    ['still loading', () => new Promise(() => undefined)],
  ] as const)('I-W8: %s → no DOM at all, nothing thrown', async (_name, given) => {
    answer = given as () => Promise<unknown>;
    const { container } = render(
      <div data-testid="host">
        <DecisionWaitingPill />
      </div>
    );
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByTestId('host').childNodes).toHaveLength(0);
    expect(container.querySelector('[data-testid="sidebar-decision-waiting"]')).toBeNull();
  });

  it('outside the worktrees provider nothing is read', async () => {
    cache.value = null;
    render(<DecisionWaitingPill />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Q1: a new poll beat within 30 s of the last read reads nothing; after 30 s it reads again (no timer of its own)', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { rerender } = render(<DecisionWaitingPill key="a" />);
    await screen.findByTestId('sidebar-decision-waiting');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(start + 29_999);
    cache.value = { worktrees: [] };
    rerender(<DecisionWaitingPill key="a" />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(start + 30_000);
    cache.value = { worktrees: [] };
    rerender(<DecisionWaitingPill key="a" />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
