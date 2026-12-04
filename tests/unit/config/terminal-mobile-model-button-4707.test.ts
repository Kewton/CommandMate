/**
 * The phone's model button, for every tool and every screen (#4707-1, K13 §3-1
 * #4).
 *
 * ## What was wrong
 *
 * `MobileTerminalTab`'s `openModelPicker` branched on `cliToolId === 'opencode'`
 * and sent `/model` to everyone else, so opencode-v2 — which has no `/model`
 * and opens its picker with the same `ctrl+x m` chord as v1 — sent a slash
 * command (the Issue's R3). The chord itself already lived in
 * `OpencodeQuickKeys` (`V2_GROUPS`' `models` entry), so the phone now reads that
 * module's `opencodeModelPickerKeys`, which only reads the strip's table.
 *
 * ## The invariant (PM disposition 12-04, plan C)
 *
 * The phone's button sends NO `Escape` for opencode-v2, on every screen. An
 * `Escape` is an answer on the approval strip / question form (#2945), and an
 * earlier version that decided "is a picker up?" in the browser re-derived the
 * server's `detectDialog` with other markers and diverged from it twice (review
 * P1-1, r2 P1-1). So the button does not read the screen at all: the screen
 * axis below is held with the real fixtures to show the answer is the same
 * plain chord on each one, and `MobileTerminalTab-model-button-4707.test.tsx`
 * observes the same on the wire with the frame actually on the pane.
 *
 * Known limit (accepted): with a picker / the palette already open, the `m` of
 * `ctrl+x m` lands in its filter (#2983's measurement). Nothing is answered;
 * while a dialog is open the chat card's `Escape`-led model keys are the way
 * through.
 *
 * ## Shape
 *
 * Tool × screen. A cell is `{ keys, sendsModelCommand }`: the literal keys of
 * ONE `/special-keys` request, and whether the caller's fallback `/model` is the
 * answer instead (empty keys). Screens are frames from the existing fixtures
 * (the launch screen, `Select model`, `Commands`, #2945's approval strip and
 * question form). Expectation comes from ONE oracle
 * (`./terminal-surface-4703.oracle`), which does not import `src/`.
 *
 * Every non-home screen is declared `alike` home: v2 must send the same
 * non-Escape chord there (plan C). That sameness is the point, so it is named
 * rather than left to go unnoticed.
 *
 * ## Red before the fix
 *
 * Committed BEFORE `opencodeModelPickerKeys` existed: the dynamic import below
 * finds no such export, so every row throws "opencodeModelPickerKeys is not a
 * function" (all rows red). The companion rendering test
 * `MobileTerminalTab-model-button-4707.test.tsx` carries the Issue's exact red
 * — v2 posting `/model` — because it drives the real button.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { defineTableTest, type TableRow } from '@tests/helpers/table-test';
import { CLI_TOOL_IDS, type CLIToolType } from '@/lib/cli-tools/types';
import {
  MODEL_BUTTON_ORACLE,
  MODEL_BUTTON_SCREENS,
  modelButtonOracle,
  type ModelButtonScreen,
  type OracleTool,
} from './terminal-surface-4703.oracle';

const FIXTURES = path.resolve(__dirname, '../../fixtures');
const read = (dir: string, name: string): string =>
  fs.readFileSync(path.join(FIXTURES, dir, `${name}.txt`), 'utf-8');

/** The frame each screen is measured on (existing fixtures, no new capture). */
const FRAME_OF: Record<ModelButtonScreen, string> = {
  home: read('opencode-v2-model-keys-2983', 'home'),
  picker: read('opencode-v2-model-keys-2983', 'select-model-ctrl-x-m'),
  palette: read('opencode-v2-model-keys-2983', 'commands-ctrl-p'),
  approval: read('opencode-v2-live-2945', 'permission-required'),
  question: read('opencode-v2-live-2945', 'question'),
  // P1-1: the same approval / question frames with a title-like history row
  // (`Commands        esc`) inserted above them — the coexistence the review
  // found, built from the committed fixtures rather than a new capture.
  'approval-with-title': withTitleRow(read('opencode-v2-live-2945', 'permission-required')),
  'question-with-title': withTitleRow(read('opencode-v2-live-2945', 'question')),
};

/**
 * `frame` with a dialog-title-shaped row (`Commands        esc`, the row
 * `findOpencodeV2DialogTitle` reads) inserted into its first blank line, ABOVE
 * the approval strip / question form the frame already holds (review P1-1).
 */
function withTitleRow(frame: string): string {
  const lines = frame.split('\n');
  const blank = lines.findIndex((line) => line.trim() === '');
  if (blank < 0) throw new Error('fixture has no blank line to hold the title row');
  lines[blank] = '              Commands                                         esc';
  return lines.join('\n');
}

/** The tool axis: the two chord tools plus the `/model` neutral they differ from. */
const MODEL_BUTTON_TOOLS = ['claude', 'opencode', 'opencode-v2'] as const;

/**
 * Typed with the frame as a second argument on purpose: the product reads no
 * frame (plan C), but every call below still hands it the screen's real frame,
 * so a later change that makes the answer depend on the pane again (and sends
 * an `Escape` on some screen) turns these rows red.
 */
let opencodeModelPickerKeys:
  | ((cliToolId: CLIToolType, frame?: string | null) => readonly string[])
  | undefined;

beforeAll(async () => {
  // Dynamic on purpose: the module is a client component, and this file is a
  // node-environment test (the same import shape the #2046 vocabulary suite
  // uses). Missing before the fix, which is the red this commit records.
  ({ opencodeModelPickerKeys } = await import('@/components/worktree/OpencodeQuickKeys'));
});

defineTableTest<unknown>({
  name: 'the phone model button for every tool and screen (#4707-1)',
  axes: {
    tool: {
      values: MODEL_BUTTON_TOOLS,
      neutral: 'claude',
    },
    screen: {
      values: MODEL_BUTTON_SCREENS,
      neutral: 'home',
      // v2 sends the SAME no-Escape chord here as on home; Escape is an answer,
      // not a way out of a dialog (#2945). Named so the sameness is deliberate.
      alike: [
        {
          value: 'picker',
          reason: 'PM plan C: the phone never sends Escape; known limit: m lands in the picker filter (#2983)',
        },
        {
          value: 'palette',
          reason: 'PM plan C: the phone never sends Escape; known limit: m lands in the Commands filter (#2983)',
        },
        { value: 'approval', reason: 'v2 must not send Escape on the approval strip: it answers the prompt (#2945)' },
        { value: 'question', reason: 'v2 must not send Escape on the question form: esc dismiss is the answer (#2945)' },
        {
          value: 'approval-with-title',
          reason: 'P1-1: a title-like history row beside the approval strip is not a picker; no Escape (#2945)',
        },
        {
          value: 'question-with-title',
          reason: 'P1-1: a title-like history row beside the question form is not a picker; no Escape (#2945)',
        },
      ],
    },
  },
  oracle: modelButtonOracle,
  run: (row: TableRow) => {
    const keys = opencodeModelPickerKeys!(
      row.tool as CLIToolType,
      FRAME_OF[row.screen as ModelButtonScreen],
    );
    return { keys, sendsModelCommand: keys.length === 0 };
  },
});

describe('the phone model button covers every tool and names its source (#4707-1)', () => {
  it('every cell carries a non-empty source', () => {
    for (const tool of Object.keys(MODEL_BUTTON_ORACLE) as OracleTool[]) {
      for (const screen of MODEL_BUTTON_SCREENS) {
        const source = MODEL_BUTTON_ORACLE[tool][screen].source;
        expect(typeof source, `${tool}.${screen}`).toBe('string');
        expect(source.trim().length, `${tool}.${screen}`).toBeGreaterThan(0);
      }
    }
  });

  it('opencode and opencode-v2 are the only tools with a chord; every other CLI tool answers /model', () => {
    for (const tool of CLI_TOOL_IDS) {
      for (const screen of MODEL_BUTTON_SCREENS) {
        const keys = opencodeModelPickerKeys!(tool, FRAME_OF[screen]);
        if (tool === 'opencode' || tool === 'opencode-v2') {
          expect(keys.length, `${tool}/${screen}`).toBeGreaterThan(0);
        } else {
          expect(keys, `${tool}/${screen}`).toEqual([]);
        }
      }
    }
  });

  it('v2 sends no Escape on any screen (PM plan C invariant)', () => {
    // Literal keys, every screen of the table: the plain models chord of
    // V2_GROUPS, never an Escape (an answer on the approval strip / question
    // form, #2945). Known limit: inside an open picker / palette the m lands in
    // its filter (#2983); nothing is answered.
    for (const screen of MODEL_BUTTON_SCREENS) {
      const keys = opencodeModelPickerKeys!('opencode-v2', FRAME_OF[screen]);
      expect(keys, screen).toEqual(['C-x', 'm']);
      expect(keys.filter((key) => key === 'Escape'), screen).toHaveLength(0);
    }
  });
});
