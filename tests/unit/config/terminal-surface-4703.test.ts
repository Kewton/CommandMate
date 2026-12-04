/**
 * The terminal surface of every CLI tool, one table (Issue #4703, K13).
 *
 * ## What this is for
 *
 * K13 §2 is one sentence: the surface decisions were written as
 * `cliToolId === 'opencode'` comparisons and "in the set means yes" collections,
 * so a new tool (opencode-v2, #2934) silently got the "not V1" default and
 * nothing went red. This table makes every (tool, column) answer explicit and
 * sourced, and is red before the fix for exactly the cells #4703 / #4707 change.
 *
 * ## Shape
 *
 * The direct product of `tool` (all 9 `CLI_TOOL_IDS`, spelled out in the oracle)
 * and `column` (the 5 surface decisions: three from `getTerminalDisplayCompaction`,
 * plus `disableAutoFollow` and `hasSubscriptionSource`). Expectations come from
 * ONE oracle (`./terminal-surface-4703.oracle`), which does not import `src/`.
 *
 * Two tools (codex, antigravity) share all five surface values with claude, so
 * the `tool` axis declares them `alike` — a discrimination the table genuinely
 * cannot make, named rather than silently green.
 *
 * ## Q1 (approved 2026-12-04) — the v2 compaction cells
 *
 * The opencode-v2 compaction is `true` / `true` / `frame`, measured like V1
 * (K13 §3-2) and approved with the `tests/unit/config/terminal-display-compaction-2049.test.ts`
 * and `tests/unit/config/terminal-display-compaction-tile-2510.test.ts`
 * expectations it changes. The two cells #4703 / #4707 fix — `disableAutoFollow`
 * and `hasSubscriptionSource` — also expect `true`.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import { CLI_TOOL_IDS, type CLIToolType } from '@/lib/cli-tools/types';
import { getTerminalDisplayCompaction } from '@/config/terminal-display-compaction';
import { hasSubscriptionSource, shouldDisableAutoFollow } from '@/config/terminal-surface-spec';
import {
  ORACLE_TOOLS,
  SURFACE_COLUMNS,
  TERMINAL_SURFACE_ORACLE,
  terminalSurfaceOracle,
  type OracleTool,
  type SurfaceColumn,
} from './terminal-surface-4703.oracle';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const read = (relative: string): string => fs.readFileSync(path.join(REPO_ROOT, relative), 'utf-8');

/** The product's answer for one (tool, column) cell. */
function surfaceOf(tool: CLIToolType, column: SurfaceColumn): boolean | 'frame' | 'viewport' {
  switch (column) {
    case 'compactTuiLayoutPadding':
      return getTerminalDisplayCompaction(tool).compactTuiLayoutPadding;
    case 'preservePaintedPanelRows':
      return getTerminalDisplayCompaction(tool).preservePaintedPanelRows;
    case 'mobileWrapMode':
      return getTerminalDisplayCompaction(tool).mobileWrapMode;
    case 'disableAutoFollow':
      return shouldDisableAutoFollow(tool);
    case 'hasSubscriptionSource':
      return hasSubscriptionSource(tool);
  }
}

defineTableTest<unknown>({
  name: 'terminal surface of every CLI tool (#4703, K13)',
  axes: {
    tool: {
      values: ORACLE_TOOLS,
      neutral: 'claude',
      // These tools answer every column exactly as claude does; the table cannot
      // discriminate them by a surface value, so it says so with the reason.
      alike: [
        { value: 'codex', reason: 'all five surface values equal claude (compact claude/codex, no #379 menu TUI, push source)' },
        { value: 'antigravity', reason: 'all five surface values equal claude (compacts, no painted row, no #379 menu TUI, push source)' },
      ],
    },
    column: {
      values: SURFACE_COLUMNS,
      neutral: 'compactTuiLayoutPadding',
    },
  },
  oracle: terminalSurfaceOracle,
  run: (row: TableRow) => surfaceOf(row.tool as CLIToolType, row.column as SurfaceColumn),
});

describe('the table covers every declared tool and column, and every cell is sourced (#4703)', () => {
  it('the oracle names every CLI_TOOL_IDS tool (spelled out, not imported)', () => {
    expect([...ORACLE_TOOLS].sort()).toEqual([...CLI_TOOL_IDS].sort());
  });

  it('the oracle gives each tool all five columns', () => {
    for (const tool of ORACLE_TOOLS) {
      expect(Object.keys(TERMINAL_SURFACE_ORACLE[tool]).sort(), tool).toEqual([...SURFACE_COLUMNS].sort());
    }
  });

  it('every cell carries a non-empty source (measured Issue/fixture, or why unmeasured)', () => {
    for (const tool of ORACLE_TOOLS) {
      for (const column of SURFACE_COLUMNS) {
        const source = TERMINAL_SURFACE_ORACLE[tool][column].source;
        expect(typeof source, `${tool}.${column}`).toBe('string');
        expect(source.trim().length, `${tool}.${column}`).toBeGreaterThan(0);
      }
    }
  });

  it('pins the three approved v2 compaction cells, with K13 and the Q1 approval as their source', () => {
    // Q1 was approved on 2026-12-04: v2 now compacts like V1, and this pins the
    // approved values rather than leaving them to the product default.
    const v2 = TERMINAL_SURFACE_ORACLE['opencode-v2' as OracleTool];
    expect(v2.compactTuiLayoutPadding.value).toBe(true);
    expect(v2.preservePaintedPanelRows.value).toBe(true);
    expect(v2.mobileWrapMode.value).toBe('frame');
    // The measurement AND the approval behind the values are stated in the
    // oracle's source: dropping either one has to make this red.
    expect(v2.mobileWrapMode.source).toContain('K13');
    expect(v2.mobileWrapMode.source).toContain('approved Q1');
  });
});

describe('R5: the standalone terminal page lists opencode-v2 (#4707-3)', () => {
  const page = read('src/app/worktrees/[id]/terminal/page.tsx');

  it('offers an OpenCode V2 button in its cliTools list', () => {
    expect(page).toContain("id: 'opencode-v2'");
    expect(page).toContain("name: 'OpenCode V2'");
  });

  it('keeps the tool ids it already offered', () => {
    for (const id of ['claude', 'codex', 'gemini', 'opencode', 'bash']) {
      expect(page, id).toContain(`id: '${id}'`);
    }
  });
});
