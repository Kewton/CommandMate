/**
 * Issue #4578: the daily metrics prompt leaves the look-up to `metrics-find-issue.ts` and writes the key into
 * its comments. The prompt is what the scheduled AI follows, so its wording is held here.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const PROMPT = fs.readFileSync(path.resolve(__dirname, '../../../docs/agent-health/metrics-prompt.md'), 'utf8');

describe('docs/agent-health/metrics-prompt.md (#4578)', () => {
  it('looks for the Issue with the script', () => {
    expect(PROMPT).toContain(
      "npx tsx scripts/agent-health/metrics-find-issue.ts --key '<key>' --date \"$(TZ=Asia/Tokyo date +%F)\"; echo \"FIND_EXIT=$?\""
    );
  });

  it('no longer matches by hand: no first-line rule, no search, no reading of comments', () => {
    expect(PROMPT).not.toContain('先頭行');
    expect(PROMPT).not.toContain('gh issue list');
    expect(PROMPT).not.toContain('gh issue view');
    expect(PROMPT).not.toContain('--search');
  });

  it('branches on every output of the script', () => {
    expect(PROMPT).toContain('`found=<番号> …`');
    expect(PROMPT).toContain('`commented_today=0`');
    expect(PROMPT).toContain('`commented_today=1`');
    expect(PROMPT).toContain('`found=none`');
  });

  it('files nothing for a key whose look-up failed, and reports it', () => {
    expect(PROMPT).toContain('`FIND_EXIT=0` 以外: その key は飛ばす（立てない・コメントしない）');
    expect(PROMPT).toContain('find_failed=<key をカンマ区切り>');
  });

  it('puts the date on line 1 of a comment and the key on line 2', () => {
    expect(PROMPT).toMatch(/\n *<!-- metrics-date:<YYYY-MM-DD> -->\n *<!-- <key> -->\n *<summary と evidence>\n/);
  });

  it('takes the date of the comment from the same JST date as --date', () => {
    expect(PROMPT).toContain('1 行目の `<YYYY-MM-DD>` は `--date` に渡したのと同じ JST の日付');
  });
});
