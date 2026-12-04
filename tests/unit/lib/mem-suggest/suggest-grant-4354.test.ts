/**
 * `decision_grant_expired` is the full list's only (Issue #4354 PR1c; re-instruction 1, claude P2-2):
 * quiet keeps its seven codes (design `mem-prompt-4226.md` §3.2 is not rewritten), and the quiet line
 * with every quiet code at once, and 999+ items, stays within its 280 bytes (§3.4).
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { formatQuietLine, MEM_SUGGEST_QUIET_LINE_MAX_BYTES } from '@/lib/mem-suggest/rules';
import { MEM_SUGGEST_QUIET_CODES } from '@/types/mem-suggest';

const QUIET_BEFORE_4354 = ['now_missing', 'now_stale', 'decision_unreflected', 'manual_stale', 'open_count', 'evidence_missing', 'decision_no_destination'];

describe('[#4354 PR1c] decision_grant_expired and the quiet line', () => {
  it('quiet’s codes are the seven it had; decision_grant_expired is not one of them', () => {
    expect([...MEM_SUGGEST_QUIET_CODES].sort()).toEqual([...QUIET_BEFORE_4354].sort());
    expect(MEM_SUGGEST_QUIET_CODES).not.toContain('decision_grant_expired');
  });

  it('every quiet code at once, 999+ items: the line is within 280 bytes', () => {
    const hits = MEM_SUGGEST_QUIET_CODES.map((code, index) => ({ code, itemIds: Array.from({ length: 200 }, (_, n) => `id-${index}-${n}`) }));
    const line = formatQuietLine(hits);
    expect(line).not.toBeNull();
    expect(line).toContain('999+');
    expect(Buffer.byteLength(line as string, 'utf8')).toBeLessThanOrEqual(MEM_SUGGEST_QUIET_LINE_MAX_BYTES);
  });
});
