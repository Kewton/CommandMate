/**
 * The Report tab's Model placeholder is a table keyed by tool id (Issue #4712).
 *
 * The component used to pick the placeholder with `selectedTool === 'opencode'`,
 * so `opencode-v2` (which has taken `--model` since #2974 and is in
 * `TOOLS_WITH_MODEL_SUPPORT`) fell through to the plain hint. The fix is a
 * `Record` with a row for EVERY allowed tool — not "absent means default" — so a
 * tool added to `SUMMARY_ALLOWED_TOOLS` without a placeholder row is a type
 * error, and no display code compares a tool id literal again (#4703).
 *
 * @vitest-environment node
 */

import { describe, it, expect } from 'vitest';
import {
  SUMMARY_ALLOWED_TOOLS,
  SUMMARY_MODEL_PLACEHOLDER_KEYS,
} from '@/config/review-config';

describe('SUMMARY_MODEL_PLACEHOLDER_KEYS (Issue #4712)', () => {
  it('has exactly one row per allowed tool (the same set, not a subset)', () => {
    expect(Object.keys(SUMMARY_MODEL_PLACEHOLDER_KEYS).sort()).toEqual(
      [...SUMMARY_ALLOWED_TOOLS].sort(),
    );
  });

  it('names the provider/model hint for both opencode generations and the plain one for the rest', () => {
    expect(SUMMARY_MODEL_PLACEHOLDER_KEYS).toEqual({
      claude: 'report.modelPlaceholder',
      codex: 'report.modelPlaceholder',
      copilot: 'report.modelPlaceholder',
      antigravity: 'report.modelPlaceholder',
      opencode: 'report.modelPlaceholderOpencode',
      'opencode-v2': 'report.modelPlaceholderOpencode',
    });
  });
});
