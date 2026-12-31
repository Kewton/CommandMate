/**
 * The Auto-Yes toggle and its dialog on a tool Auto-Yes does not support
 * (Issue #3823).
 *
 * The label stands ON and OFF alike, and nothing beside it says a confirmation or
 * a question is answered: a "not supported" next to "answers permissions
 * automatically" would leave the reader to pick one. Rendered over the real
 * dictionaries, in both languages, because the wording is what is held.
 *
 * @vitest-environment jsdom
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const locale = vi.hoisted(() => ({ current: 'ja' }));
vi.mock('next-intl', async () => {
  const { createRealIntlMock } = await import('@tests/helpers/real-intl');
  return createRealIntlMock(() => locale.current);
});

import { AutoYesConfirmDialog } from '@/components/worktree/AutoYesConfirmDialog';
import { AutoYesToggle, type AutoYesToggleParams } from '@/components/worktree/AutoYesToggle';
import { DEFAULT_AUTO_YES_DURATION } from '@/config/auto-yes-config';

const OTHER_TOOLS = ['claude', 'codex', 'copilot', 'opencode', 'opencode-v2', 'antigravity', 'command-code'];

/** What a screen of an unsupported tool must not say, and a supported one does. */
const LANGUAGES = [
  {
    language: 'ja',
    label: '非対応',
    notices: {
      gemini: 'Auto-Yes はこの道具の確認に答えません（非対応）。確認はあなたが答えます',
      'vibe-local':
        'Auto-Yes はこの道具の確認に答えません（非対応）。vibe-local は確認なしで実行する設定（`-y`）で起動しています',
    },
    promises: /自動で答え|自動で「yes」|自動応答|おまかせ|慎重/,
    risk: '自動応答により、意図しない操作',
    disclaimer: '開発者は一切の責任を負いません',
  },
  {
    language: 'en',
    label: 'Not supported',
    notices: {
      gemini: 'Auto-Yes does not answer the confirmations of this tool (not supported). You answer them',
      'vibe-local':
        'Auto-Yes does not answer the confirmations of this tool (not supported). vibe-local is started with the setting that runs without confirming (`-y`)',
    },
    promises: /are answered|answered automatically|automatically sends|Automatic responses|Careful|Recommended/i,
    risk: 'Automatic responses may result in unintended operations',
    disclaimer: 'The developers assume no responsibility',
  },
] as const;

function makeOnToggle() {
  return vi.fn<(params: AutoYesToggleParams) => Promise<void>>().mockResolvedValue(undefined);
}

/** Everything the reader can read under `root`, tooltips included. */
function wording(root: HTMLElement): string {
  const titles = Array.from(root.querySelectorAll('[title]'), (element) => element.getAttribute('title') ?? '');
  return [root.textContent ?? '', ...titles].join('\n');
}

const on = () => ({ enabled: true, expiresAt: Date.now() + 3_600_000 });
const off = () => ({ enabled: false, expiresAt: null });

describe.each(LANGUAGES)('[#3823] in $language', ({ language, label, notices, promises, risk, disclaimer }) => {
  beforeEach(() => {
    locale.current = language;
  });

  describe.each(['gemini', 'vibe-local'] as const)('%s', (tool) => {
    it.each([
      ['ON', on],
      ['OFF', off],
    ] as const)('the toggle says so while %s, and promises nothing', (_state, props) => {
      const { container } = render(
        <AutoYesToggle {...props()} onToggle={makeOnToggle()} cliToolName={tool} answerMode="recommended" blockedByContract />
      );

      const badge = screen.getByTestId('auto-yes-unsupported');
      expect(badge.textContent).toBe(label);
      expect(badge.getAttribute('title')).toBe(notices[tool]);
      expect(screen.queryByTestId('auto-yes-answer-mode')).toBeNull();
      expect(screen.queryByTestId('auto-yes-blocked-by-contract')).toBeNull();
      expect(wording(container)).not.toMatch(promises);
    });

    it('the dialog says so in place of what is answered, and still turns it on', async () => {
      const onToggle = makeOnToggle();
      render(<AutoYesToggle {...off()} onToggle={onToggle} cliToolName={tool} />);
      fireEvent.click(screen.getByRole('switch'));

      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByTestId('auto-yes-unsupported-notice').textContent).toBe(notices[tool]);
      expect(within(dialog).queryByTestId('auto-yes-long-duration-note')).toBeNull();
      expect(within(dialog).queryByTestId('auto-yes-answer-mode-careful')).toBeNull();
      expect(wording(dialog)).not.toMatch(promises);
      expect(dialog.textContent).toContain(disclaimer);

      fireEvent.click(within(dialog).getByTestId('confirm-button'));
      await waitFor(() => expect(onToggle).toHaveBeenCalledTimes(1));
      expect(onToggle.mock.calls[0][0]).toMatchObject({ enabled: true, duration: DEFAULT_AUTO_YES_DURATION });
    });
  });

  it.each(OTHER_TOOLS)('%s carries no label, ON or OFF', (tool) => {
    const first = render(<AutoYesToggle {...on()} onToggle={makeOnToggle()} cliToolName={tool} answerMode="recommended" />);
    expect(screen.queryByTestId('auto-yes-unsupported')).toBeNull();
    expect(screen.getByTestId('auto-yes-answer-mode')).toBeDefined();
    first.unmount();

    render(<AutoYesToggle {...off()} onToggle={makeOnToggle()} cliToolName={tool} />);
    expect(screen.queryByTestId('auto-yes-unsupported')).toBeNull();
  });

  it('control: the dialog of a supported tool makes the promises the two must not', () => {
    render(<AutoYesConfirmDialog isOpen onConfirm={vi.fn()} onCancel={vi.fn()} cliToolName="Claude" />);

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByTestId('auto-yes-unsupported-notice')).toBeNull();
    expect(within(dialog).getByTestId('auto-yes-long-duration-note')).toBeDefined();
    expect(wording(dialog)).toMatch(promises);
    expect(dialog.textContent).toContain(risk);
    expect(dialog.textContent).toContain(disclaimer);
  });
});
