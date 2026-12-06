/**
 * The decision screen's head (Issue #4354 PR2, design `docs/design/mem-approval-4354.md` §4.1・§4.2,
 * #4493): three lines of counts read from the list's `counts` as they are (I-W1, nothing counted
 * again on the screen), three fixed sentences of the working rules, and the rows that ended within
 * 24 hours folded — in Japanese and in English.
 *
 * - Line 1: 承認待ち = `pending` (not `open`: a grant is not awaiting approval), 反映待ち = `recorded`.
 * - Line 2: 行き先なし・許可（期限切れ）. Line 3: 終わった許可・取り下げた決定 (24 hours).
 * - An older server (counts without the breakdown): line 1 falls back to `open`, lines 2・3 are not
 *   drawn (unknown is not said as 0). `ambiguous`: the unknown line only.
 *
 * Positive control: before PR2 line 1 showed `open` (5 here, not 1) and lines 2・3 did not exist.
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import ja from '../../../../locales/ja/common.json';
import en from '../../../../locales/en/common.json';

const locale = vi.hoisted(() => ({ current: 'ja' as 'ja' | 'en' }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock(() => locale.current);
});

import { DecisionPromotePanel } from '@/components/mem/DecisionPromotePanel';

const view = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: 'decision',
  state,
  text: `決定 ${id}`,
  closeWhen: null,
  promoteTo: 'issue:#1',
  quote: null,
  quoteAt: null,
  evidence: [],
  closeNote: null,
  owner: { instanceId: 'claude', worktreeId: 'wt' },
  createdBy: 'agent',
  updatedBy: 'agent',
  version: 1,
  createdAt: '2026-11-22T00:00:00.000Z',
  updatedAt: '2026-11-22T00:00:00.000Z',
  closedAt: null,
  closeReason: null,
  stale: false,
  frozen: false,
  ...extra,
});

const DETAIL = { mode: 'on', approvable: true, open: 5, recorded: 2, pending: 1, grants: 2, expiredGrants: 1, noDestination: 1, endedGrants: 1, withdrawnDecisions: 1 };

let listBody: Record<string, unknown>;

beforeEach(() => {
  locale.current = 'ja';
  listBody = {
    ok: true,
    mode: 'on',
    branch: 'feature/x',
    counts: DETAIL,
    decisions: [{ item: view('d-open', 'open'), unreflected: false, operations: [] }],
    unresolved: [],
    worktrees: [{ id: 'wt', path: '/w', name: 'wt', branch: 'feature/x' }],
    recentlyEnded: [
      { item: view('d-grant', 'closed', { promoteTo: null, closedAt: '2026-11-22T01:00:00.000Z', closeReason: 'condition' }), ended: 'endedGrant' },
      { item: view('d-withdrawn', 'closed', { closedAt: '2026-11-22T00:30:00.000Z', closeReason: 'withdrawn' }), ended: 'withdrawn' },
    ],
  };
  global.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => listBody }) as Response) as unknown as typeof fetch;
});

afterEach(() => {
  vi.restoreAllMocks();
});

type Messages = { mem: { decisions: { counts: Record<string, string>; rules: Record<string, string>; foldRecent: string } } };
const messages = { ja, en } as unknown as Record<'ja' | 'en', Messages>;
const fill = (template: string, values: Record<string, number>) => template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key]));

describe('§4.1: three lines of counts, the list’s own (I-W1)', () => {
  it.each(['ja', 'en'] as const)('%s: 承認待ち is pending, then 行き先なし・許可（期限切れ）, then what ended in 24 hours', async (lang) => {
    locale.current = lang;
    render(<DecisionPromotePanel repositoryId="r" branch="feature/x" />);
    const m = messages[lang].mem.decisions;
    const line = await screen.findByTestId('decision-counts');
    expect(line.textContent).toBe(fill(m.counts.line, { open: 1, recorded: 2 }));
    expect(screen.getByTestId('decision-counts-grants').textContent).toBe(fill(m.counts.grantsExpired, { noDestination: 1, grants: 2, expired: 1 }));
    expect(screen.getByTestId('decision-counts-recent').textContent).toBe(fill(m.counts.recent, { ended: 1, withdrawn: 1 }));
  });

  it('no expired grant: line 2 without the expired part', async () => {
    listBody.counts = { ...DETAIL, open: 4, expiredGrants: 0 };
    render(<DecisionPromotePanel repositoryId="r" branch="feature/x" />);
    expect((await screen.findByTestId('decision-counts-grants')).textContent).toBe(fill(messages.ja.mem.decisions.counts.grants, { noDestination: 1, grants: 2 }));
  });

  it('(older server) counts without the breakdown: line 1 is open, lines 2・3 are not drawn', async () => {
    listBody.counts = { mode: 'on', approvable: true, open: 5, recorded: 2 };
    delete listBody.recentlyEnded;
    render(<DecisionPromotePanel repositoryId="r" branch="feature/x" />);
    expect((await screen.findByTestId('decision-counts')).textContent).toBe(fill(messages.ja.mem.decisions.counts.line, { open: 5, recorded: 2 }));
    expect(screen.queryByTestId('decision-counts-grants')).toBeNull();
    expect(screen.queryByTestId('decision-counts-recent')).toBeNull();
    expect(screen.queryByTestId('decision-fold-recent')).toBeNull();
  });

  it('ambiguous: the unknown line only (never 0)', async () => {
    listBody = {
      ...listBody,
      mode: 'ambiguous',
      ambiguous: { reason: 'root-settings-differ', roots: [] },
      counts: { mode: 'ambiguous', approvable: false, open: null, recorded: null, pending: null, grants: null, expiredGrants: null, noDestination: null, endedGrants: null, withdrawnDecisions: null },
      decisions: [],
      recentlyEnded: [],
    };
    render(<DecisionPromotePanel repositoryId="r" branch="feature/x" />);
    expect((await screen.findByTestId('decision-counts')).textContent).toBe(messages.ja.mem.decisions.counts.unknown);
    expect(screen.queryByTestId('decision-counts-grants')).toBeNull();
    expect(screen.queryByTestId('decision-counts-recent')).toBeNull();
  });
});

describe('§4.2: three sentences of the working rules; #4493: the rows that ended, folded', () => {
  it.each(['ja', 'en'] as const)('%s: the three sentences, in order', async (lang) => {
    locale.current = lang;
    render(<DecisionPromotePanel repositoryId="r" branch="feature/x" />);
    const rules = messages[lang].mem.decisions.rules;
    const items = Array.from((await screen.findByTestId('decision-rules')).querySelectorAll('li')).map((li) => li.textContent);
    expect(items).toEqual([rules.record, rules.basis, rules.grants]);
  });

  it('the fold lists the rows the server counted, newest first, each with how it ended', async () => {
    render(<DecisionPromotePanel repositoryId="r" branch="feature/x" />);
    const fold = await screen.findByTestId('decision-fold-recent');
    expect(fold.querySelector('summary')?.textContent).toBe(fill(messages.ja.mem.decisions.foldRecent, { count: 2 }));
    expect(Array.from(fold.querySelectorAll('li[data-ended]')).map((li) => [li.getAttribute('data-testid'), li.getAttribute('data-ended')])).toEqual([
      ['decision-recent-d-grant', 'endedGrant'],
      ['decision-recent-d-withdrawn', 'withdrawn'],
    ]);
    expect(fold.textContent).toContain('決定 d-withdrawn');
  });
});
