/**
 * The Auto-Yes toggle and its dialog on a tool Auto-Yes does not support
 * (Issue #3823).
 *
 * The label stands ON and OFF alike, and nothing beside it says a confirmation or
 * a question is answered: a "not supported" next to "answers permissions
 * automatically" would leave the reader to pick one. What may stand there is
 * written out below, word for word, and every scene must show exactly that: a
 * list of forbidden words lets the next contrary sentence through.
 *
 * Rendered with the real next-intl over the real dictionaries, in both languages.
 *
 * @vitest-environment jsdom
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('next-intl', async (importOriginal) => await importOriginal<typeof import('next-intl')>());

import { NextIntlClientProvider } from 'next-intl';
import { AutoYesConfirmDialog } from '@/components/worktree/AutoYesConfirmDialog';
import { AutoYesToggle, type AutoYesToggleParams } from '@/components/worktree/AutoYesToggle';
import { DEFAULT_AUTO_YES_DURATION } from '@/config/auto-yes-config';

const HOUR = 3_600_000;
const NOW = new Date('2027-01-01T00:00:00Z').getTime();

const TOOLS = [
  { tool: 'gemini', name: 'Gemini' },
  { tool: 'vibe-local', name: 'Vibe Local' },
] as const;
type Unsupported = (typeof TOOLS)[number]['tool'];

const OTHER_TOOLS = [
  ['claude', 'Claude'],
  ['codex', 'Codex'],
  ['copilot', 'Copilot'],
  ['opencode', 'OpenCode'],
  ['opencode-v2', 'OpenCode V2'],
  ['antigravity', 'Antigravity'],
  ['command-code', 'Command Code'],
] as const;

/** What the dialog of an unsupported tool shows besides the two parts a click opens. */
interface DialogWords {
  /** From the title to the presets. */
  top: (tool: Unsupported, name: string) => string[];
  /** The list `Other` opens. */
  other: string[];
  /** The stop condition's label and its `?` button. */
  stopLabel: string[];
  /** What the `?` button opens. */
  tips: string[];
  bottom: string[];
}

interface Language {
  language: 'ja' | 'en';
  label: string;
  notices: Record<Unsupported, string>;
  dialog: DialogWords;
  toggle: { mode: string; target: string; left: string; released: string[] };
  /** What a supported tool's dialog says and an unsupported one's must not. */
  promises: RegExp;
  risk: string;
  disclaimer: string;
  onlyThisSession: (name: string) => string;
}

const HOURS = Array.from({ length: 24 }, (_, index) => index + 1);
const NOTICE_JA = {
  gemini: 'Auto-Yes はこの道具の確認に答えません（非対応）。確認はあなたが答えます',
  'vibe-local':
    'Auto-Yes はこの道具の確認に答えません（非対応）。vibe-local は確認なしで実行する設定（`-y`）で起動しています',
};
const NOTICE_EN = {
  gemini: 'Auto-Yes does not answer the confirmations of this tool (not supported). You answer them',
  'vibe-local':
    'Auto-Yes does not answer the confirmations of this tool (not supported). vibe-local is started with the setting that runs without confirming (`-y`)',
};

const LANGUAGES: readonly Language[] = [
  {
    language: 'ja',
    label: '非対応',
    notices: NOTICE_JA,
    dialog: {
      top: (tool, name) => [
        `Auto Yesモードを有効にしますか？（${name}）`,
        '[aria-label] 閉じる',
        NOTICE_JA[tool],
        '1時間後に自動でOFFになります。',
        '有効時間',
        '1時間',
        '3時間',
        '8時間',
        'その他',
      ],
      other: ['[aria-label] 有効時間（1〜24時間）', ...HOURS.map((hours) => `${hours}時間`)],
      stopLabel: ['Stop条件（正規表現）', '[aria-label] 正規表現のヒント', '?'],
      tips: [
        '正規表現Tips',
        '\\bcat\\b',
        '… 単語単位でマッチ（部分一致を防止）',
        'error|fatal',
        '… OR条件（いずれかにマッチ）',
        '(?i)error',
        '… 大文字小文字は区別されます',
      ],
      bottom: [
        'ターミナル出力がこのパターンにマッチした場合、Auto-Yesを自動停止します',
        '[placeholder] 例: rm -rf|DROP TABLE|force push',
        '免責事項：',
        'Auto Yesモードの使用により発生した問題について、開発者は一切の責任を負いません。自己責任でご利用ください。',
        'キャンセル',
        '同意して有効化',
      ],
    },
    toggle: {
      mode: 'Auto Yes モード',
      target: 'Auto Yes の対象',
      left: '残り時間',
      released: [
        '[title] サーバーの再起動で Auto Yes が解除されました（自動では戻りません）。必要なら ON にし直してください。元の許可の期限まで、または ON / OFF を操作するまで表示されます。',
        '再起動で解除',
      ],
    },
    promises: /自動で答え|自動で「yes」|自動応答|おまかせ|慎重/,
    risk: '自動応答により、意図しない操作',
    disclaimer: '開発者は一切の責任を負いません',
    onlyThisSession: (name) =>
      `※ Auto Yesは現在選択中の${name}セッションのみに適用されます。他のCLIツールには影響しません。`,
  },
  {
    language: 'en',
    label: 'Not supported',
    notices: NOTICE_EN,
    dialog: {
      top: (tool, name) => [
        `Enable Auto Yes mode? (${name})`,
        '[aria-label] Close',
        NOTICE_EN[tool],
        'Will automatically turn OFF after 1 hour.',
        'Duration',
        '1 hour',
        '3 hours',
        '8 hours',
        'Other',
      ],
      other: [
        '[aria-label] Duration (1-24 hours)',
        ...HOURS.map((hours) => (hours === 1 ? '1 hour' : `${hours} hours`)),
      ],
      stopLabel: ['Stop condition (regex)', '[aria-label] Regex tips', '?'],
      tips: [
        'Regex Tips',
        '\\bcat\\b',
        '… match whole word only (prevents partial match)',
        'error|fatal',
        '… OR condition (matches either)',
        '(?i)error',
        '… matching is case-sensitive',
      ],
      bottom: [
        'Auto-Yes will be automatically stopped when terminal output matches this pattern',
        '[placeholder] e.g. rm -rf|DROP TABLE|force push',
        'Disclaimer:',
        'The developers assume no responsibility for any issues arising from the use of Auto Yes mode. Use at your own risk.',
        'Cancel',
        'Agree and enable',
      ],
    },
    toggle: {
      mode: 'Auto Yes mode',
      target: 'Auto Yes target',
      left: 'Time remaining',
      released: [
        '[title] A server restart turned Auto Yes off (it is not turned back on automatically). Turn it on again if you still want it on. Shown until the original grant would have expired, or until you toggle it.',
        'Released by restart',
      ],
    },
    promises: /are answered|answered automatically|automatically sends|Automatic responses|Careful|Recommended/i,
    risk: 'Automatic responses may result in unintended operations',
    disclaimer: 'The developers assume no responsibility',
    onlyThisSession: (name) =>
      `* Auto Yes applies only to the currently selected ${name} session. It does not affect other CLI tools.`,
  },
];

/** A stop pattern the dialog refuses, and the one sentence it then adds: English in both languages. */
const REFUSED_PATTERNS = [
  { why: 'too long', pattern: 'a'.repeat(501), error: 'Pattern must be 500 characters or less' },
  {
    why: 'slow',
    pattern: '(a+)+$',
    error: 'Pattern may cause performance issues (catastrophic backtracking detected)',
  },
  { why: 'broken', pattern: '[b-a]', error: 'Invalid regular expression syntax' },
] as const;

const READ_ATTRIBUTES = ['title', 'aria-label', 'placeholder'] as const;

/** Every word under `root` in document order: one entry per text node, `[attribute]` before an attribute's. */
function wordsOf(root: Element): string[] {
  const words: string[] = [];
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? '').trim();
      if (text !== '') words.push(text);
      return;
    }
    if (node instanceof Element) {
      for (const attribute of READ_ATTRIBUTES) {
        const value = node.getAttribute(attribute);
        if (value) words.push(`[${attribute}] ${value}`);
      }
    }
    node.childNodes.forEach(visit);
  };
  visit(root);
  return words;
}

const messagesOf = (language: string): Record<string, Record<string, unknown>> =>
  Object.fromEntries(
    ['autoYes', 'common'].map((namespace) => [
      namespace,
      JSON.parse(readFileSync(path.resolve(__dirname, `../../../../locales/${language}/${namespace}.json`), 'utf8')),
    ])
  );

function makeOnToggle() {
  return vi.fn<(params: AutoYesToggleParams) => Promise<void>>().mockResolvedValue(undefined);
}

const on = () => ({ enabled: true, expiresAt: NOW + HOUR });
const off = () => ({ enabled: false, expiresAt: null });

beforeEach(() => {
  // The countdown is one of the words; only the clock stands still.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each(LANGUAGES)(
  '[#3823] in $language',
  ({ language, label, notices, dialog: words, toggle, promises, risk, disclaimer, onlyThisSession }) => {
    const show = (ui: ReactElement) =>
      render(
        <NextIntlClientProvider
          locale={language}
          timeZone="UTC"
          messages={messagesOf(language)}
          onError={(error) => {
            throw error;
          }}
        >
          {ui}
        </NextIntlClientProvider>
      );

    /** The dialog the toggle of `tool` opens. */
    function openDialog(tool: string, onToggle = makeOnToggle()): HTMLElement {
      show(<AutoYesToggle {...off()} onToggle={onToggle} cliToolName={tool} />);
      fireEvent.click(screen.getByRole('switch'));
      return screen.getByRole('dialog');
    }

    describe.each(TOOLS)('$tool', ({ tool, name }) => {
      const badge = [`[title] ${notices[tool]}`, label];
      const named = [`[aria-label] ${toggle.target}`, '(', name, ')'];
      const switchWords = [`[aria-label] ${toggle.mode}`, 'Auto Yes'];
      const countdown = [`[aria-label] ${toggle.left}`, '1:00:00'];

      it('the dialog shows these words and no others', () => {
        expect(wordsOf(openDialog(tool))).toEqual([...words.top(tool, name), ...words.stopLabel, ...words.bottom]);
      });

      it('the dialog with the other durations open: these words and no others', () => {
        const dialog = openDialog(tool);
        fireEvent.click(within(dialog).getByTestId('auto-yes-duration-other'));
        expect(wordsOf(dialog)).toEqual([
          ...words.top(tool, name),
          ...words.other,
          ...words.stopLabel,
          ...words.bottom,
        ]);
      });

      it('the dialog with the regex tips open: these words and no others', () => {
        const dialog = openDialog(tool);
        fireEvent.click(within(dialog).getByTestId('regex-tips-button'));
        expect(wordsOf(dialog)).toEqual([
          ...words.top(tool, name),
          ...words.stopLabel,
          ...words.tips,
          ...words.bottom,
        ]);
      });

      it.each(REFUSED_PATTERNS)('the dialog with a $why stop pattern: these words and no others', ({ pattern, error }) => {
        const dialog = openDialog(tool);
        fireEvent.change(within(dialog).getByTestId('stop-pattern-input'), { target: { value: pattern } });
        const [description, placeholder, ...rest] = words.bottom;
        expect(wordsOf(dialog)).toEqual([
          ...words.top(tool, name),
          ...words.stopLabel,
          description,
          placeholder,
          error,
          ...rest,
        ]);
      });

      it('the toggle while ON, under a contract that stops it: these words and no others', () => {
        const { container } = show(
          <AutoYesToggle
            {...on()}
            onToggle={makeOnToggle()}
            cliToolName={tool}
            answerMode="recommended"
            blockedByContract
          />
        );
        expect(wordsOf(container)).toEqual([...switchWords, ...named, ...countdown, ...badge]);
      });

      it('the toggle while ON where the tab names the tool (the phone): these words and no others', () => {
        const { container } = show(
          <AutoYesToggle
            {...on()}
            onToggle={makeOnToggle()}
            cliToolName={tool}
            answerMode="careful"
            inline
            showToolName={false}
          />
        );
        expect(wordsOf(container)).toEqual([...switchWords, ...countdown, ...badge]);
      });

      it('the toggle while OFF: these words and no others', () => {
        const { container } = show(<AutoYesToggle {...off()} onToggle={makeOnToggle()} cliToolName={tool} />);
        expect(wordsOf(container)).toEqual([...switchWords, ...named, ...badge]);
      });

      it('the toggle while OFF, released by a restart: these words and no others', () => {
        const { container } = show(
          <AutoYesToggle {...off()} onToggle={makeOnToggle()} cliToolName={tool} releasedByRestart />
        );
        expect(wordsOf(container)).toEqual([...switchWords, ...named, ...badge, ...toggle.released]);
      });

      it('the dialog still turns it on', async () => {
        const onToggle = makeOnToggle();
        fireEvent.click(within(openDialog(tool, onToggle)).getByTestId('confirm-button'));
        await waitFor(() => expect(onToggle).toHaveBeenCalledTimes(1));
        expect(onToggle.mock.calls[0][0]).toMatchObject({ enabled: true, duration: DEFAULT_AUTO_YES_DURATION });
      });
    });

    it.each(OTHER_TOOLS)('%s carries no label, ON or OFF', (tool) => {
      const first = show(
        <AutoYesToggle {...on()} onToggle={makeOnToggle()} cliToolName={tool} answerMode="recommended" />
      );
      expect(screen.queryByTestId('auto-yes-unsupported')).toBeNull();
      expect(screen.getByTestId('auto-yes-answer-mode')).toBeDefined();
      first.unmount();

      show(<AutoYesToggle {...off()} onToggle={makeOnToggle()} cliToolName={tool} />);
      expect(screen.queryByTestId('auto-yes-unsupported')).toBeNull();
    });

    it.each(OTHER_TOOLS)('%s: the dialog still says which session it applies to', (tool, name) => {
      expect(wordsOf(openDialog(tool))).toContain(onlyThisSession(name));
    });

    it('control: the dialog of a supported tool makes the promises the two must not', () => {
      show(<AutoYesConfirmDialog isOpen onConfirm={vi.fn()} onCancel={vi.fn()} cliToolName="Claude" />);

      const dialog = screen.getByRole('dialog');
      expect(within(dialog).queryByTestId('auto-yes-unsupported-notice')).toBeNull();
      expect(within(dialog).getByTestId('auto-yes-long-duration-note')).toBeDefined();
      expect(dialog.textContent).toMatch(promises);
      expect(dialog.textContent).toContain(risk);
      expect(dialog.textContent).toContain(disclaimer);
    });
  }
);
