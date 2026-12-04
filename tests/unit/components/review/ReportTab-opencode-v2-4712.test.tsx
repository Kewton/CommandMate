/**
 * ReportTab: the Model placeholder follows the selected tool (Issue #4712)
 *
 * `opencode-v2` is in `TOOLS_WITH_MODEL_SUPPORT` (it takes `--model` since
 * #2974), but the placeholder branch only knew `opencode`, so v2 showed the
 * bare model-name hint. This suite uses the **real** `SUMMARY_ALLOWED_TOOLS` and
 * pins the key each tool resolves to, so "v2 shows the provider/model hint" is
 * a statement about the component, not about a mock list.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import React from 'react';
import { SUMMARY_ALLOWED_TOOLS } from '@/config/review-config';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

beforeEach(() => {
  vi.clearAllMocks();
  global.fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/api/templates')) {
      return Promise.resolve({ ok: true, json: async () => ({ templates: [] }) });
    }
    if (url.includes('/api/daily-summary')) {
      return Promise.resolve({ ok: true, json: async () => ({ report: null, messageCount: 5 }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
});

import ReportTab from '@/components/review/ReportTab';

async function select(tool: string): Promise<void> {
  render(React.createElement(ReportTab));
  await waitFor(() => expect(screen.getByTestId('tool-selector')).toBeDefined());
  fireEvent.change(screen.getByTestId('tool-selector'), { target: { value: tool } });
}

describe('ReportTab Model placeholder (Issue #4712)', () => {
  it('shows the provider/model hint for opencode-v2', async () => {
    await select('opencode-v2');
    const input = screen.getByTestId('model-input') as HTMLInputElement;
    expect(input).toBeDefined();
    expect(input.placeholder).toBe('report.modelPlaceholderOpencode');
  });

  it('keeps opencode on the same provider/model hint as before', async () => {
    await select('opencode');
    const input = screen.getByTestId('model-input') as HTMLInputElement;
    expect(input.placeholder).toBe('report.modelPlaceholderOpencode');
  });

  it('gives copilot the plain model hint, as before', async () => {
    await select('copilot');
    const input = screen.getByTestId('model-input') as HTMLInputElement;
    expect(input.placeholder).toBe('report.modelPlaceholder');
  });

  it('still shows no Model box for claude or codex', async () => {
    await select('claude');
    expect(screen.queryByTestId('model-input')).toBeNull();
    cleanup();
    await select('codex');
    expect(screen.queryByTestId('model-input')).toBeNull();
  });

  it('offers opencode-v2 in the selector (the whitelist carried it)', async () => {
    render(React.createElement(ReportTab));
    await waitFor(() => expect(screen.getByTestId('tool-selector')).toBeDefined());
    const selectEl = screen.getByTestId('tool-selector') as HTMLSelectElement;
    const values = Array.from(selectEl.options).map((o) => o.value);
    expect(values).toEqual([...SUMMARY_ALLOWED_TOOLS]);
    expect(values).toContain('opencode-v2');
  });
});
