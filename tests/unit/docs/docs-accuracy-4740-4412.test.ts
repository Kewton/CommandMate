/**
 * The docs must say what the modules they describe actually do (Issues #4740, #4412).
 *
 * Every expected value is imported from the module that owns it (`OPENCODE_PANE_HEIGHT`,
 * `TOOLS_WITH_RUN_OPTIONS`, ...) and compared with the value taken out of the prose, so a
 * change in the source turns the doc red instead of the literal in this file going stale.
 *
 * The extraction helpers are shown on temporary files first (positive control: the text
 * before the fix fails; negative control: the fixed text passes), so a helper that always
 * says "fine" cannot pass this suite. Nothing under the repository is rewritten.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OPENCODE_PANE_HEIGHT } from '@/config/tmux-pane-config';
import { GEMINI_PANE_HEIGHT } from '@/lib/cli-tools/capture-spec';
import { CLI_TOOL_IDS } from '@/lib/cli-tools/types';
import {
  STATUS_DETECTION_CAPTURE_LINES,
} from '@/config/status-capture-config';
import { TOOLS_WITH_RUN_OPTIONS } from '@/lib/cmate-cli-tool-parser';
import { CACHE_TTL_MS } from '@/lib/tmux/tmux-capture-cache';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const read = (relative: string): string => fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');

/** The tools whose capture rows are `OPENCODE_PANE_HEIGHT`, derived from the id list. */
const OPENCODE_VARIANTS = CLI_TOOL_IDS.filter((id) => id.startsWith('opencode'));

/** The `n` that follows a constant name as `CONSTANT(200)` or `CONSTANT（200）`. */
function statedNumber(text: string, constant: string): number | undefined {
  const match = text.match(new RegExp(`\`?${constant}\`?\\s*[（(](\\d+)[）)]`));
  return match ? Number(match[1]) : undefined;
}

/** The tool ids a phrase names as accepting a flag list (`opencode` と `opencode-v2` に限り). */
function flagListTools(text: string): string[] {
  const match = text.match(/`([a-z0-9-]+)`(?:\s*と\s*`([a-z0-9-]+)`)?\s*に限り\s*\*\*フラグの並び\*\*/);
  if (!match) return [];
  return [match[1], match[2]].filter((id): id is string => Boolean(id));
}

/** The seconds a TTL cell states, from `TTL=2秒（CACHE_TTL_MS=2000）`. */
function ttlSeconds(text: string): number | undefined {
  const match = text.match(/TTL=(\d+)秒[（(]CACHE_TTL_MS=(\d+)[）)]/);
  if (!match) return undefined;
  return Number(match[2]) / 1000 === Number(match[1]) ? Number(match[1]) : undefined;
}

/** The heading count at the given level (`##` = 2, `###` = 3). */
function headingCount(text: string, level: number): number {
  const marker = '#'.repeat(level) + ' ';
  return text.split('\n').filter((line) => line.startsWith(marker)).length;
}

/** Lines in a table, excluding the `|---|` separator rows. */
function tableRows(text: string): number {
  return text.split('\n').filter(
    (line) => line.trimStart().startsWith('|') && !/^\s*\|[\s\-:|]+\|\s*$/.test(line),
  ).length;
}

/** Fence marker lines (``` or ~~~), including indented ones inside lists. */
function fenceLines(text: string): number {
  return text.split('\n').filter((line) => /^\s*(`{3,}|~{3,})/.test(line)).length;
}

/** The slice from `start` up to (not including) `end`. */
function section(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  expect(from, `section marker not found: ${start}`).toBeGreaterThanOrEqual(0);
  expect(to, `section end not found: ${end}`).toBeGreaterThan(from);
  return text.slice(from, to);
}

const CAPTURE_ARCH_DOC = 'docs/design/multi-agent-state-architecture.md';
const SCHEDULES_JA = 'docs/user-guide/cmate-schedules-guide.md';
const SCHEDULES_EN = 'docs/en/user-guide/cmate-schedules-guide.md';

describe('capture rows name every tool and the row count the source gives them (#4740)', () => {
  const consumerLine = (body: string): string => {
    const line = body
      .split('\n')
      .find((candidate) => candidate.includes('の消費者は 2 つある'));
    expect(line, 'the captureSpec() consumer paragraph is missing').toBeDefined();
    return line!;
  };

  it('the current rule names the opencode variants and their OPENCODE_PANE_HEIGHT rows', () => {
    const line = consumerLine(read(CAPTURE_ARCH_DOC));
    const match = line.match(
      /`([a-z0-9-]+)`(?:\s*と\s*`([a-z0-9-]+)`)?\s*に\s*`OPENCODE_PANE_HEIGHT`（(\d+)）/,
    );
    expect(match, 'the current resolveCaptureSpec() rule is missing from the paragraph').not.toBeNull();
    const named = [match![1], match![2]].filter((id): id is string => Boolean(id));
    expect(named).toEqual(OPENCODE_VARIANTS);
    expect(Number(match![3])).toBe(OPENCODE_PANE_HEIGHT);
    expect(statedNumber(line, 'GEMINI_PANE_HEIGHT')).toBe(GEMINI_PANE_HEIGHT);
    expect(statedNumber(line, 'STATUS_DETECTION_CAPTURE_LINES')).toBe(
      STATUS_DETECTION_CAPTURE_LINES,
    );
  });
});

describe('the schedules guide names every tool that takes a flag list (#4740)', () => {
  it('the ja guide lists exactly the TOOLS_WITH_RUN_OPTIONS members', () => {
    const intro = section(
      read(SCHEDULES_JA),
      '#### opencode の run オプション（Issue #2044）',
      '| フラグ |',
    );
    expect(flagListTools(intro)).toEqual([...TOOLS_WITH_RUN_OPTIONS]);
  });
});

describe('the en schedules guide carries the v1 run-options section (#4740)', () => {
  it('keeps the same structure as the ja section', () => {
    const ja = section(
      read(SCHEDULES_JA),
      '#### opencode の run オプション（Issue #2044）',
      '### vibe-local',
    );
    const en = section(
      read(SCHEDULES_EN),
      '#### opencode run options (Issue #2044)',
      '### vibe-local',
    );
    expect({
      h3: headingCount(en, 3),
      fences: fenceLines(en),
      tableRows: tableRows(en),
    }).toEqual({
      h3: headingCount(ja, 3),
      fences: fenceLines(ja),
      tableRows: tableRows(ja),
    });
    // The v2 section tells the reader its spelling is v1's, so the v1 section must exist.
    expect(read(SCHEDULES_EN)).toContain('with the same spelling as v1');
  });
});

describe('the en internal guides and release guide match their ja originals (#4412)', () => {
  const PAIRS = [
    {
      name: 'TESTING_GUIDE',
      ja: 'docs/internal/TESTING_GUIDE.md',
      en: 'docs/en/internal/TESTING_GUIDE.md',
      section: {
        jaStart: '## テストの落とし穴',
        jaEnd: '## トラブルシューティング',
        enStart: '## Test Pitfalls',
        enEnd: '## Troubleshooting',
      },
    },
    {
      name: 'MANUAL_TESTING_GUIDE',
      ja: 'docs/internal/MANUAL_TESTING_GUIDE.md',
      en: 'docs/en/internal/MANUAL_TESTING_GUIDE.md',
      section: {
        jaStart: '## 実機の UAT の罠',
        jaEnd: '## Next Steps (Phase 2)',
        enStart: '## Real-Machine UAT Pitfalls',
        enEnd: '## Next Steps (Phase 2)',
      },
    },
    {
      name: 'release-guide',
      ja: 'docs/release-guide.md',
      en: 'docs/en/release-guide.md',
      section: {
        jaStart: '5. **Vibe メトリクスを確認**',
        jaEnd: '### Step 0.5',
        enStart: '5. **Confirm the Vibe metrics**',
        enEnd: '### Step 0.5',
      },
    },
  ] as const;

  for (const pair of PAIRS) {
    it(`${pair.name}: the en document has the same heading skeleton as the ja one`, () => {
      const ja = read(pair.ja);
      const en = read(pair.en);
      expect({
        h2: headingCount(en, 2),
        h3: headingCount(en, 3),
        fences: fenceLines(en),
        tableRows: tableRows(en),
      }).toEqual({
        h2: headingCount(ja, 2),
        h3: headingCount(ja, 3),
        fences: fenceLines(ja),
        tableRows: tableRows(ja),
      });
    });

    it(`${pair.name}: the translated section keeps the ja section's structure`, () => {
      const ja = section(read(pair.ja), pair.section.jaStart, pair.section.jaEnd);
      const en = section(read(pair.en), pair.section.enStart, pair.section.enEnd);
      expect({
        h3: headingCount(en, 3),
        fences: fenceLines(en),
        tableRows: tableRows(en),
      }).toEqual({
        h3: headingCount(ja, 3),
        fences: fenceLines(ja),
        tableRows: tableRows(ja),
      });
    });
  }

  it('the en release guide carries the "old version stays running" section (Issue #2271)', () => {
    const ja = section(
      read('docs/release-guide.md'),
      '## リリースしても稼働サーバは旧版のまま（Issue #2271）',
      '## Claude Code Skill',
    );
    const en = section(
      read('docs/en/release-guide.md'),
      '## Releases Leave the Running Server on the Old Version (Issue #2271)',
      '## Releasing with the Claude Code Skill',
    );
    expect({ h3: headingCount(en, 3), tableRows: tableRows(en) }).toEqual({
      h3: headingCount(ja, 3),
      tableRows: tableRows(ja),
    });
    expect(en).toContain('#2271');
  });
});

describe('extraction controls (#4740)', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** Writes `body` to a fresh temporary file and returns it. */
  const tmp = (name: string, body: string): string => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-accuracy-4740-'));
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return file;
  };

  it('positive control: the pre-fix capture sentence names only opencode', () => {
    const file = tmp(
      'old.md',
      '- **`captureSpec()` の消費者は 2 つある**: 初版は `getStatusCaptureLines`（opencode → `OPENCODE_PANE_HEIGHT` / gemini → `GEMINI_PANE_HEIGHT` / その他 → `STATUS_DETECTION_CAPTURE_LINES`）が決めていた。\n',
    );
    const line = fs.readFileSync(file, 'utf8');
    expect(line.match(/`(opencode)`\s*に\s*`OPENCODE_PANE_HEIGHT`（(\d+)）/)).toBeNull();
  });

  it('negative control: the fixed capture sentence yields the source row count', () => {
    const file = tmp(
      'new.md',
      '現在の `resolveCaptureSpec()` は `opencode` と `opencode-v2` に `OPENCODE_PANE_HEIGHT`（200）、`gemini` に `GEMINI_PANE_HEIGHT`（200）、その他に `STATUS_DETECTION_CAPTURE_LINES`（1000）を返す。\n',
    );
    const line = fs.readFileSync(file, 'utf8');
    expect(statedNumber(line, 'OPENCODE_PANE_HEIGHT')).toBe(OPENCODE_PANE_HEIGHT);
    expect(statedNumber(line, 'GEMINI_PANE_HEIGHT')).toBe(GEMINI_PANE_HEIGHT);
    expect(statedNumber(line, 'STATUS_DETECTION_CAPTURE_LINES')).toBe(
      STATUS_DETECTION_CAPTURE_LINES,
    );
  });

  it('positive control: the old flag-list sentence names opencode alone', () => {
    const file = tmp('old.md', 'CLI Tool 列は `opencode` に限り**フラグの並び**を受け付けます。\n');
    expect(flagListTools(fs.readFileSync(file, 'utf8'))).not.toEqual([...TOOLS_WITH_RUN_OPTIONS]);
  });

  it('negative control: the fixed flag-list sentence names both members', () => {
    const file = tmp('new.md', 'CLI Tool 列は `opencode` と `opencode-v2` に限り**フラグの並び**を受け付けます。\n');
    expect(flagListTools(fs.readFileSync(file, 'utf8'))).toEqual([...TOOLS_WITH_RUN_OPTIONS]);
  });

  it('the TTL reader rejects the stale 2 seconds and accepts CACHE_TTL_MS', () => {
    const file = tmp('ttl.md', 'TTL=2秒（CACHE_TTL_MS=2000）\n');
    expect(ttlSeconds(fs.readFileSync(file, 'utf8'))).not.toBe(CACHE_TTL_MS / 1000);
    expect(ttlSeconds(`TTL=${CACHE_TTL_MS / 1000}秒（CACHE_TTL_MS=${CACHE_TTL_MS}）`)).toBe(
      CACHE_TTL_MS / 1000,
    );
  });
});
