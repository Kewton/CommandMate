/**
 * OpenCode V2's status capture asks for its pane's height, not the inline
 * tools' 1000 rows (Issue #4738 item 4).
 *
 * v2's pane is created `OPENCODE_PANE_HEIGHT` rows tall (`opencode-v2.ts`
 * `windowHeight`) and renders in the alternate screen, so `capture-pane` can
 * never return more than that. The ladder in `capture-spec.ts` knew this for
 * v1 and gemini but not for v2, which therefore asked for
 * `STATUS_DETECTION_CAPTURE_LINES`.
 *
 * Wrong implementations each test is here to reject:
 *  - X1 v2 left out                 → whole-table `toEqual` against the oracle
 *  - X2 `200` written as a literal  → `OPENCODE_PANE_HEIGHT` mocked to 321
 *  - X3 widened match / others move → whole-table `toEqual` (I1)
 *  - X4 `usesAlternateScreen` moved → the oracle carries that column too
 *  - X5 readers see another frame   → every live v2 fixture sliced both ways
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI_TOOL_IDS, type CLIToolType } from '@/lib/cli-tools/types';
import { resolveCaptureSpec } from '@/lib/cli-tools/capture-spec';
import { OPENCODE_PANE_HEIGHT } from '@/config/tmux-pane-config';
import { STATUS_DETECTION_CAPTURE_LINES } from '@/config/status-capture-config';
import { sliceOutput } from '@/lib/tmux/tmux-capture-cache';
import type { CaptureSpec } from '@/types/cli-tool-contracts';

/**
 * Written out independently of `capture-spec.ts` and of `ALTERNATE_SCREEN_CLI_TOOLS`:
 * heights from the pane each tool is created with, alternate screen from the
 * measured `#{alternate_on}` recorded in `types.ts`.
 */
function oracle(opencodeHeight: number): Record<CLIToolType, CaptureSpec> {
  return {
    claude: { statusLines: STATUS_DETECTION_CAPTURE_LINES, usesAlternateScreen: true },
    codex: { statusLines: STATUS_DETECTION_CAPTURE_LINES, usesAlternateScreen: false },
    gemini: { statusLines: 200, usesAlternateScreen: false },
    'vibe-local': { statusLines: STATUS_DETECTION_CAPTURE_LINES, usesAlternateScreen: false },
    opencode: { statusLines: opencodeHeight, usesAlternateScreen: true },
    copilot: { statusLines: STATUS_DETECTION_CAPTURE_LINES, usesAlternateScreen: true },
    antigravity: { statusLines: STATUS_DETECTION_CAPTURE_LINES, usesAlternateScreen: false },
    'command-code': { statusLines: STATUS_DETECTION_CAPTURE_LINES, usesAlternateScreen: false },
    'opencode-v2': { statusLines: opencodeHeight, usesAlternateScreen: true },
  };
}

function table(
  resolve: (id: CLIToolType) => CaptureSpec,
  ids: readonly CLIToolType[] = CLI_TOOL_IDS,
): Record<string, CaptureSpec> {
  return Object.fromEntries(ids.map((id) => [id, resolve(id)]));
}

describe('resolveCaptureSpec table (Issue #4738 X1/X3/X4)', () => {
  it('equals the oracle as a whole, statusLines and usesAlternateScreen alike', () => {
    expect(table(resolveCaptureSpec)).toEqual(oracle(OPENCODE_PANE_HEIGHT));
  });

  it('covers exactly the registered tools', () => {
    expect(Object.keys(oracle(OPENCODE_PANE_HEIGHT)).sort()).toEqual([...CLI_TOOL_IDS].sort());
  });
});

describe('opencode-v2 follows OPENCODE_PANE_HEIGHT (Issue #4738 X2)', () => {
  afterEach(() => {
    vi.doUnmock('@/config/tmux-pane-config');
    vi.resetModules();
  });

  it('moves with the pane-height constant rather than a literal', async () => {
    vi.resetModules();
    vi.doMock('@/config/tmux-pane-config', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@/config/tmux-pane-config')>()),
      OPENCODE_PANE_HEIGHT: 321,
    }));
    const mocked = await import('@/lib/cli-tools/capture-spec');
    expect(table(mocked.resolveCaptureSpec)).toEqual(oracle(321));
  });
});

const FIXTURES_ROOT = path.resolve(__dirname, '../../fixtures');
const V2_FRAMES = fs
  .readdirSync(FIXTURES_ROOT)
  .filter((dir) => dir.startsWith('opencode-v2-live-'))
  .flatMap((dir) =>
    fs
      .readdirSync(path.join(FIXTURES_ROOT, dir))
      .filter((f) => f.endsWith('.txt'))
      .map((f) => path.join(dir, f)),
  )
  .sort();

describe('status readers see the same v2 frame before and after (Issue #4738 X5 / I3)', () => {
  it(`slices every live v2 fixture identically at the new count and at 1000 (${V2_FRAMES.length} frames)`, () => {
    expect(V2_FRAMES.length).toBeGreaterThan(0);
    const statusLines = resolveCaptureSpec('opencode-v2').statusLines;
    const diverging = V2_FRAMES.filter((rel) => {
      const frame = fs.readFileSync(path.join(FIXTURES_ROOT, rel), 'utf8');
      return sliceOutput(frame, statusLines) !== sliceOutput(frame, STATUS_DETECTION_CAPTURE_LINES);
    });
    expect(diverging).toEqual([]);
  });

  describe('controls for the comparison itself', () => {
    let tmp: string | null = null;
    afterEach(() => {
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
      tmp = null;
    });

    function frameFile(rows: number): string {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-spec-4738-'));
      const file = path.join(tmp, 'frame.txt');
      fs.writeFileSync(file, Array.from({ length: rows }, (_, i) => `row ${i}`).join('\n') + '\n');
      return fs.readFileSync(file, 'utf8');
    }

    it('positive: a frame taller than the pane would be cut, so the comparison can fail', () => {
      const frame = frameFile(OPENCODE_PANE_HEIGHT + 1);
      expect(sliceOutput(frame, OPENCODE_PANE_HEIGHT)).not.toBe(
        sliceOutput(frame, STATUS_DETECTION_CAPTURE_LINES),
      );
    });

    it('negative: a frame exactly the pane height is returned whole either way', () => {
      const frame = frameFile(OPENCODE_PANE_HEIGHT);
      expect(sliceOutput(frame, OPENCODE_PANE_HEIGHT)).toBe(frame);
      expect(sliceOutput(frame, STATUS_DETECTION_CAPTURE_LINES)).toBe(frame);
    });
  });
});
