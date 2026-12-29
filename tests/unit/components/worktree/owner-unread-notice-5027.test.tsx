/**
 * What the unsent-input bar says when Clear is refused because the server could
 * not ask tmux whose session it is (Issue #5027).
 *
 * Drawn with the real dictionaries: the sentence a person reads is the subject,
 * and the global mock would only give back its key.
 *
 * @vitest-environment jsdom
 */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const locale = vi.hoisted(() => ({ current: 'en' }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock(() => locale.current);
});

import { UnsentComposerBar } from '@/components/worktree/UnsentComposerBar';

/** The refusal as a server without the mark sends it. */
const WITHOUT_FIELD = {
  error: 'tmux session "mcbd-claude-w-1" belongs to another CommandMate server',
  code: 'session_owned_by_other_server',
  sessionName: 'mcbd-claude-w-1',
  sessionPath: null,
};

const UNREADABLE = {
  ...WITHOUT_FIELD,
  error: 'Could not confirm which CommandMate server session "mcbd-claude-w-1" belongs to (no answer from tmux)',
  unreadable: true,
};

/** The labels of the button that clears and of the one that closes the notice. */
const LABELS = {
  ja: { clear: 'クリア', dismiss: '閉じる' },
  en: { clear: 'Clear', dismiss: 'Dismiss' },
};

type Locale = keyof typeof LABELS;

/** Press Clear, have it refused with `body`, and read the whole notice. */
async function noticeFor(language: Locale, body: unknown): Promise<string | null> {
  locale.current = language;
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve(body) }))
  );
  render(<UnsentComposerBar worktreeId="w-1" cliToolId="claude" composerText="/work-plan" />);
  fireEvent.click(screen.getByRole('button', { name: LABELS[language].clear }));
  // A notice comes up for every refusal; which one is what is compared.
  return (await screen.findByTestId('unsent-composer-clear-error')).textContent;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the notice for a Clear refused over the owner of the session (Issue #5027)', () => {
  it.each([
    {
      language: 'ja' as const,
      text: 'どのサーバーのセッションか確かめられなかったため、クリアしませんでした。少し待ってからもう一度お試しください。',
    },
    {
      language: 'en' as const,
      text: 'Could not confirm which server this session belongs to, so it was not cleared. Try again in a moment.',
    },
  ])('[先に赤] says that the owner could not be confirmed ($language)', async ({ language, text }) => {
    expect(await noticeFor(language, UNREADABLE)).toBe(`${text}${LABELS[language].dismiss}`);
  });

  it.each([
    {
      language: 'ja' as const,
      text: '別のサーバーが管理しているセッションのため、クリアできませんでした。',
    },
    {
      language: 'en' as const,
      text: 'Could not clear: this session is owned by another server.',
    },
  ])('[対照] names another server, as before, without the mark ($language)', async ({ language, text }) => {
    expect(await noticeFor(language, WITHOUT_FIELD)).toBe(`${text}${LABELS[language].dismiss}`);
  });

  it('[対照] names another server, as before, when the mark is anything but true', async () => {
    expect(await noticeFor('en', { ...UNREADABLE, unreadable: 'true' })).toBe(
      'Could not clear: this session is owned by another server.Dismiss'
    );
  });

  it('[対照] does not read the mark under another code', async () => {
    expect(await noticeFor('en', { ...UNREADABLE, code: 'INSTANCE_INPUT_BUSY' })).toBe(
      'Could not clear: a send is in progress. Wait a moment and try again.Dismiss'
    );
  });
});
