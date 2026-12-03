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
 * ## Q1 (unapproved) — the v2 compaction cells
 *
 * The DESIRED opencode-v2 compaction is `true` / `true` / `frame`, measured like
 * V1 (K13 §3-2). It is NOT shipped yet: it would change the expectations of
 * `tests/unit/config/terminal-display-compaction-2049.test.ts` `:27-31` / `:35-53`,
 * which is the person's approval that is still pending. So those three cells pin
 * the SHIPPED value (`false` / `false` / `viewport`) and the oracle's `source`
 * says so by name. The two cells #4703 / #4707 DO fix — `disableAutoFollow` and
 * `hasSubscriptionSource` — expect `true`.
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

  it('the shipped v2 compaction is pinned, so Q1 is a known open decision, not a silent default', () => {
    const v2 = TERMINAL_SURFACE_ORACLE['opencode-v2' as OracleTool];
    expect(v2.compactTuiLayoutPadding.value).toBe(false);
    expect(v2.preservePaintedPanelRows.value).toBe(false);
    expect(v2.mobileWrapMode.value).toBe('viewport');
    // The desired values are stated in the oracle's source so they are not lost.
    expect(v2.mobileWrapMode.source).toContain('Q1');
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
