/**
 * Issue #4421 (S10): a refused preview on the approval screen says why and what to do next —
 * the panel's notice carries the locale sentence of the shared table
 * (`lib/promote/refusal-hints`) for the refusal's code and reason, in Japanese and in English.
 * An unknown reason gets its code's sentence.
 *
 * Positive control: before #4421 the notice was `mem.decisions.failed` with the code only, so
 * every sentence assertion fails there (M10).
 *
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ja from '../../../../locales/ja/common.json';
import en from '../../../../locales/en/common.json';

const locale = vi.hoisted(() => ({ current: 'ja' as 'ja' | 'en' }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock(() => locale.current);
});

import { DecisionPromotePanel } from '@/components/mem/DecisionPromotePanel';

const view = (id: string) => ({
  id,
  kind: 'decision',
  state: 'open',
  text: `決定 ${id}`,
  closeWhen: null,
  promoteTo: 'path:CLAUDE.md',
  quote: null,
  quoteAt: null,
  evidence: [],
  closeNote: null,
  owner: {},
  createdBy: 'agent',
  updatedBy: 'agent',
  version: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  closedAt: null,
  closeReason: null,
  stale: false,
  frozen: false,
});

/** What a POST to `…/preview` answers. */
let previewAnswer: { status: number; body: unknown };

beforeEach(() => {
  locale.current = 'ja';
  previewAnswer = { status: 400, body: { ok: false, code: 'invalid_destination', message: 'x', reason: 'agent_instructions' } };
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if ((init?.method ?? 'GET') === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          mode: 'on',
          branch: 'feature/x',
          decisions: [{ item: view('d1'), unreflected: false, operations: [] }],
          worktrees: [{ id: 'wt', path: '/w', name: 'wt', branch: 'feature/x' }],
        }),
      } as Response;
    }
    if (url.endsWith('/preview')) {
      return { ok: previewAnswer.status < 300, status: previewAnswer.status, json: async () => previewAnswer.body } as Response;
    }
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  vi.restoreAllMocks();
});

const messages = { ja, en } as const;
const refusalSentence = (lang: 'ja' | 'en', id: string): string =>
  (messages[lang] as unknown as { mem: { decisions: { refusal: Record<string, string> } } }).mem.decisions.refusal[id];

/** Select the decision and ask for its preview; returns the panel's notice. */
async function refusedPreview(): Promise<HTMLElement> {
  render(<DecisionPromotePanel repositoryId="repo" branch="feature/x" />);
  fireEvent.click(await screen.findByTestId('decision-select-d1'));
  fireEvent.click(await screen.findByTestId('decision-make-preview-d1'));
  return screen.findByTestId('decision-promote-notice');
}

describe('S10: a refused preview shows the shared table’s sentence', () => {
  it.each(['ja', 'en'] as const)('invalid_destination + agent_instructions (%s): the pair’s sentence, with the code and reason', async (lang) => {
    locale.current = lang;
    const notice = await refusedPreview();
    const sentence = refusalSentence(lang, 'agent_instructions');
    expect(sentence).toBeTruthy();
    expect(notice).toHaveAttribute('role', 'alert');
    expect(notice).toHaveTextContent(sentence);
    expect(notice).toHaveTextContent('invalid_destination: agent_instructions');
  });

  it('an unknown reason: the code’s sentence (not the pair’s, not the generic one)', async () => {
    locale.current = 'en';
    previewAnswer = { status: 502, body: { ok: false, code: 'gh_failed', message: 'x', reason: 'no_such_reason' } };
    const notice = await refusedPreview();
    await waitFor(() => expect(notice).toHaveTextContent(refusalSentence('en', 'gh_failed')));
    expect(notice).not.toHaveTextContent(refusalSentence('en', 'generic'));
    expect(notice).toHaveAttribute('role', 'alert');
  });
});
