/**
 * The expected terminal SURFACE of every CLI tool, one value per (tool, column)
 * (Issue #4703, K13).
 *
 * ## Why this file does not import `src/`
 *
 * This is a table test's expectation, so it must be an INDEPENDENT reading of
 * what each tool's terminal surface should be — not a mirror of whatever
 * `src/config/terminal-surface-spec.ts` currently answers. If it imported the
 * product it could inherit the very defect it is here to catch (see
 * `tests/unit/guards/table-oracle-independence.test.ts`). So the tool ids are
 * spelled out here as a literal union, and the table test asserts that they
 * cover `CLI_TOOL_IDS` rather than deriving them from it.
 *
 * ## The columns
 *
 * The five surface decisions that used to be scattered as `=== 'opencode'`
 * comparisons and "in the set means yes" collections:
 *
 *   - `compactTuiLayoutPadding` / `preservePaintedPanelRows` / `mobileWrapMode`
 *     — what `getTerminalDisplayCompaction` returns (Issues #1172, #2049, #2047);
 *   - `disableAutoFollow` — "read the full-screen TUI from the top" (Issue #379);
 *   - `hasSubscriptionSource` — whether the roster pane reads event sources for
 *     this tool, i.e. whether its source is a real `pull` subscription (Issue
 *     #2054, K13 §3-1 #5).
 *
 * Every cell carries `source`: either the measurement it rests on (an Issue and
 * a fixture / a device) or the reason it is NOT measured. "Not in the list means
 * no" is exactly the shape K13 §2 is about, so a value without a source would be
 * the same silent default in a new costume.
 */

/** The five surface columns, in a fixed order. */
export type SurfaceColumn =
  | 'compactTuiLayoutPadding'
  | 'preservePaintedPanelRows'
  | 'mobileWrapMode'
  | 'disableAutoFollow'
  | 'hasSubscriptionSource';

export const SURFACE_COLUMNS: readonly SurfaceColumn[] = [
  'compactTuiLayoutPadding',
  'preservePaintedPanelRows',
  'mobileWrapMode',
  'disableAutoFollow',
  'hasSubscriptionSource',
];

/** Every CLI tool id (a copy of `CLI_TOOL_IDS`, deliberately not imported). */
export const ORACLE_TOOLS = [
  'claude',
  'codex',
  'gemini',
  'vibe-local',
  'opencode',
  'copilot',
  'antigravity',
  'command-code',
  'opencode-v2',
] as const;

export type OracleTool = (typeof ORACLE_TOOLS)[number];

/** One expected cell: the value, plus where it came from (or why it is unmeasured). */
export interface CellExpectation {
  value: boolean | 'frame' | 'viewport';
  source: string;
}

/** A tool's five expected cells. */
export type ToolExpectation = Readonly<Record<SurfaceColumn, CellExpectation>>;

const NONE = 'not in the compaction policy: no measurement justifies it (#2049 acceptance "claude/codex/copilot unchanged")';

/**
 * The expected surface of every tool.
 *
 * `opencode-v2` is the tool #4703/#4707 are about. Its compaction columns are
 * pinned at the SHIPPED value (`false` / `false` / `viewport`): the desired
 * `true` / `true` / `frame` (K13 §3-2 R1, fixtures
 * `tests/fixtures/opencode-v2-live-2934/boot-idle.txt` 200 rows with 189 blank,
 * and `opencode-v2-agent-mode-3038/session-palette.txt` painted bands) is NOT
 * taken yet because it would change the expectations of
 * `tests/unit/config/terminal-display-compaction-2049.test.ts` `:27-31` and
 * `:35-53`, which is the person's approval still pending (Q1). Its
 * `disableAutoFollow` and `hasSubscriptionSource` are the fixes that land in
 * #4703 / #4707-2.
 */
export const TERMINAL_SURFACE_ORACLE: Readonly<Record<OracleTool, ToolExpectation>> = {
  claude: {
    compactTuiLayoutPadding: { value: true, source: '#1172: 1000-row pane, interactive content top / task panel bottom' },
    preservePaintedPanelRows: { value: false, source: 'draws overlays with box glyphs; no painted blank row (#2049)' },
    mobileWrapMode: { value: 'viewport', source: '#2047: not measured on a phone; re-wraps at the phone width' },
    disableAutoFollow: { value: false, source: '#1268: alternate screen, but auto-follow is kept; #379 is opencode/copilot only' },
    hasSubscriptionSource: { value: false, source: 'push hook source, not a pull subscription (#1759)' },
  },
  codex: {
    compactTuiLayoutPadding: { value: true, source: '#1172: 1000-row pane padded with layout blanks' },
    preservePaintedPanelRows: { value: false, source: 'no painted blank row (#2049)' },
    mobileWrapMode: { value: 'viewport', source: '#2047: not measured on a phone' },
    disableAutoFollow: { value: false, source: '#379: not a full-screen menu TUI' },
    hasSubscriptionSource: { value: false, source: 'push hook source (#1759)' },
  },
  gemini: {
    compactTuiLayoutPadding: { value: false, source: NONE },
    preservePaintedPanelRows: { value: false, source: 'no painted blank row (#2049)' },
    mobileWrapMode: { value: 'viewport', source: '#2047: not measured on a phone' },
    disableAutoFollow: { value: false, source: '#379: not a full-screen menu TUI' },
    hasSubscriptionSource: { value: false, source: 'push hook source (#1759)' },
  },
  'vibe-local': {
    compactTuiLayoutPadding: { value: false, source: NONE },
    preservePaintedPanelRows: { value: false, source: 'no painted blank row (#2049)' },
    mobileWrapMode: { value: 'viewport', source: '#2047: not measured on a phone' },
    disableAutoFollow: { value: false, source: '#379: not a full-screen menu TUI' },
    hasSubscriptionSource: { value: false, source: 'push hook source (#1759)' },
  },
  opencode: {
    compactTuiLayoutPadding: { value: true, source: '#2049 @1.18.22: OPENCODE_PANE_HEIGHT 200, idle frame 185 blank' },
    preservePaintedPanelRows: { value: true, source: '#2049: ctrl+p / model picker paint ~70 cols blank under ESC[48;2;20;20;20m' },
    mobileWrapMode: { value: 'frame', source: '#2047: pane pinned to OPENCODE_PANE_WIDTH 80 for the right-hand sidebar' },
    disableAutoFollow: { value: true, source: '#379: alternate-screen TUI with menus at the top' },
    hasSubscriptionSource: { value: true, source: '#1759: opencodeAgentEventSource is a definePullEventSource (sse)' },
  },
  copilot: {
    compactTuiLayoutPadding: { value: false, source: NONE },
    preservePaintedPanelRows: { value: false, source: 'no painted blank row (#2049)' },
    mobileWrapMode: { value: 'viewport', source: '#2047: not measured on a phone' },
    disableAutoFollow: { value: true, source: '#379: alternate-screen TUI with menus at the top' },
    hasSubscriptionSource: { value: false, source: 'push hook source (#1759)' },
  },
  antigravity: {
    compactTuiLayoutPadding: { value: true, source: '#3809: agy 1.4.2 top-anchored 200x1000, ~970 blank (prompt-observation-3797)' },
    preservePaintedPanelRows: { value: false, source: 'paints no blank panel row (#4000 measurement)' },
    mobileWrapMode: { value: 'viewport', source: '#2047: not measured on a phone' },
    disableAutoFollow: { value: false, source: '#379: not the opencode/copilot menu TUI' },
    hasSubscriptionSource: { value: false, source: 'push hook source (#1759)' },
  },
  'command-code': {
    compactTuiLayoutPadding: { value: true, source: '#4000: top-anchored 200x1000, ~175 content over ~825 blank (command-code-plan-review-4000)' },
    preservePaintedPanelRows: { value: true, source: '#4000: logo banner paints blank bands under ESC[48;5;60m' },
    mobileWrapMode: { value: 'viewport', source: '#2047: not measured on a phone' },
    disableAutoFollow: { value: false, source: '#4000: compacts the blank tail; not the #379 menu TUI' },
    hasSubscriptionSource: { value: false, source: 'push hook source (#2251)' },
  },
  'opencode-v2': {
    compactTuiLayoutPadding: {
      value: false,
      source: 'SHIPPED now; desired true/frame — opencode-v2-live-2934 boot-idle 189/200 blank — held for Q1 (#4703)',
    },
    preservePaintedPanelRows: {
      value: false,
      source: 'SHIPPED now; desired true — opencode-v2-agent-mode-3038 palette painted bands — held for Q1 (#4703)',
    },
    mobileWrapMode: {
      value: 'viewport',
      source: 'SHIPPED now; desired frame — same 80-col pane as v1 (opencode-v2.ts resolveOpencodePaneWidthChecked) — held for Q1 (#4703)',
    },
    disableAutoFollow: { value: true, source: '#2934: same full-screen toolkit as v1 (alternate screen); #4703 fix' },
    hasSubscriptionSource: { value: true, source: '#1759: opencodeV2AgentEventSource is a definePullEventSource (sse); #4707-2 fix' },
  },
};

/**
 * The oracle the table reads: the expected value for one (tool, column) cell.
 *
 * @param row - A table row carrying `tool` and `column`
 * @returns That cell's expected value
 */
export function terminalSurfaceOracle(row: { tool: OracleTool; column: SurfaceColumn } | Record<string, unknown>): unknown {
  const tool = (row as { tool: OracleTool }).tool;
  const column = (row as { column: SurfaceColumn }).column;
  return TERMINAL_SURFACE_ORACLE[tool][column].value;
}

/**
 * The DESIRED opencode-v2 compaction (K13 §3-2 R1), kept as data rather than an
 * assertion: it is not yet shipped because Q1 (changing the #2049 expectations)
 * is unapproved. The table's R1 control asserts the current shipped value and
 * names this as the value that waits for Q1.
 */
export const V2_DESIRED_COMPACTION = {
  compactTuiLayoutPadding: true,
  preservePaintedPanelRows: true,
  mobileWrapMode: 'frame',
} as const;

/** The shipped opencode-v2 compaction (what the product answers until Q1). */
export const V2_SHIPPED_COMPACTION = {
  compactTuiLayoutPadding: false,
  preservePaintedPanelRows: false,
  mobileWrapMode: 'viewport',
} as const;

/**
 * The screens the phone's model button can be pressed on (#4707-1), each named
 * by the fixture that shows it: the launch/home screen, a picker, the palette,
 * the approval strip and the question form.
 *
 * `approval-with-title` / `question-with-title` are the review's P1-1 case: the
 * SAME approval strip or question form, with a title-like history row
 * (`Commands        esc`) sitting above it.
 *
 * PM disposition (12-04, plan C): the phone's button never sends `Escape` for
 * opencode-v2, on ANY of these screens, so it never has to tell them apart —
 * an `Escape` is an answer on the approval strip / question form (#2945), and
 * the button does not re-derive the server's `detectDialog` order in the
 * browser. Every screen therefore expects the same plain chord.
 *
 * Known limit (accepted, #2983's measurement): with a picker / the palette
 * already open, the `m` of `ctrl+x m` lands in its filter. Nothing is answered.
 * While a dialog is open the chat card's `Escape`-led model keys are the way
 * through.
 */
export type ModelButtonScreen =
  | 'home'
  | 'picker'
  | 'palette'
  | 'approval'
  | 'question'
  | 'approval-with-title'
  | 'question-with-title';

export const MODEL_BUTTON_SCREENS: readonly ModelButtonScreen[] = [
  'home',
  'picker',
  'palette',
  'approval',
  'question',
  'approval-with-title',
  'question-with-title',
];

/** The one phone-model-button decision per (tool, screen), with its source. */
export interface ModelButtonExpectation {
  /** Keys sent in ONE `/special-keys` request; empty means `/model` is sent. */
  keys: readonly string[];
  /** True when the button sends `/model` instead of a chord. */
  sendsModelCommand: boolean;
  source: string;
}

const V2_FIXTURES = 'opencode-v2-model-keys-2983/opencode-v2-live-2945 (#2983, 2.0.18)';
const V1_CHORD = ['C-x', 'm'] as const;

/**
 * The expected phone-model-button answer of every tool on every screen
 * (#4707-1, K13 §3-1 #4).
 *
 * - opencode (V1): the measured chord `ctrl+x m`, whatever the screen — the
 *   behaviour #2357 shipped, unchanged.
 * - opencode-v2: its strip's plain `models` chord (`ctrl+x m`, no `Escape`) on
 *   every screen (PM disposition, plan C): an `Escape` is an answer on the
 *   approval strip / question form (#2945), and the phone does not read the
 *   screen. `/model` is never sent for v2. Known limit: inside an open picker /
 *   palette the `m` lands in the filter (#2983); nothing is answered.
 * - every other tool: `/model`, no chord.
 */
export const MODEL_BUTTON_ORACLE: Readonly<Record<OracleTool, Record<ModelButtonScreen, ModelButtonExpectation>>> = {
  claude: modelCommandTool('claude'),
  codex: modelCommandTool('codex'),
  gemini: modelCommandTool('gemini'),
  'vibe-local': modelCommandTool('vibe-local'),
  opencode: {
    home: { keys: V1_CHORD, sendsModelCommand: false, source: `#2357: v1's chord, unchanged; ${V2_FIXTURES}` },
    picker: { keys: V1_CHORD, sendsModelCommand: false, source: `#2357: v1's chord, unchanged; ${V2_FIXTURES}` },
    palette: { keys: V1_CHORD, sendsModelCommand: false, source: `#2357: v1's chord, unchanged; ${V2_FIXTURES}` },
    approval: { keys: V1_CHORD, sendsModelCommand: false, source: `#2357: v1's chord, unchanged; ${V2_FIXTURES}` },
    question: { keys: V1_CHORD, sendsModelCommand: false, source: `#2357: v1's chord, unchanged; ${V2_FIXTURES}` },
    'approval-with-title': { keys: V1_CHORD, sendsModelCommand: false, source: `#2357: v1's chord on every screen; ${V2_FIXTURES}` },
    'question-with-title': { keys: V1_CHORD, sendsModelCommand: false, source: `#2357: v1's chord on every screen; ${V2_FIXTURES}` },
  },
  copilot: modelCommandTool('copilot'),
  antigravity: modelCommandTool('antigravity'),
  'command-code': modelCommandTool('command-code'),
  'opencode-v2': {
    home: {
      keys: V1_CHORD,
      sendsModelCommand: false,
      source: 'home.txt: no dialog, so no Escape; the models chord opens Select model (#2983)',
    },
    picker: {
      keys: V1_CHORD,
      sendsModelCommand: false,
      source:
        'select-model-ctrl-x-m.txt: PM plan C, never Escape on the phone; known limit: m lands in the picker filter (#2983), nothing answered',
    },
    palette: {
      keys: V1_CHORD,
      sendsModelCommand: false,
      source:
        'commands-ctrl-p.txt: PM plan C, never Escape on the phone; known limit: m lands in the Commands filter (#2983), nothing answered',
    },
    approval: {
      keys: V1_CHORD,
      sendsModelCommand: false,
      source: 'permission-required.txt: Escape would be an answer on the approval strip (#2945), so none',
    },
    question: {
      keys: V1_CHORD,
      sendsModelCommand: false,
      source: 'question.txt: esc dismiss is an answer on the question form (#2945), so no Escape',
    },
    'approval-with-title': {
      keys: V1_CHORD,
      sendsModelCommand: false,
      source:
        'P1-1: a title-like history row above the approval strip changes nothing; the phone never sends Escape (PM plan C, #2945)',
    },
    'question-with-title': {
      keys: V1_CHORD,
      sendsModelCommand: false,
      source:
        'P1-1: a title-like history row above the question form changes nothing; the phone never sends Escape (PM plan C, #2945)',
    },
  },
};

/**
 * The oracle the phone-model-button table reads (#4707-1): its expected
 * `{ keys, sendsModelCommand }` for one (tool, screen) cell.
 *
 * @param row - A row carrying `tool` and `screen`
 * @returns That cell's expected value
 */
export function modelButtonOracle(
  row: { tool: OracleTool; screen: ModelButtonScreen } | Record<string, unknown>,
): unknown {
  const tool = (row as { tool: OracleTool }).tool;
  const screen = (row as { screen: ModelButtonScreen }).screen;
  const cell = MODEL_BUTTON_ORACLE[tool][screen];
  return { keys: cell.keys, sendsModelCommand: cell.sendsModelCommand };
}

function modelCommandTool(tool: OracleTool): Record<ModelButtonScreen, ModelButtonExpectation> {
  const expected = (screen: ModelButtonScreen): ModelButtonExpectation => ({
    keys: [],
    sendsModelCommand: true,
    source: `${tool}'s composer takes /model; ${V2_FIXTURES} have no chord for it, screen ${screen}`,
  });
  return {
    home: expected('home'),
    picker: expected('picker'),
    palette: expected('palette'),
    approval: expected('approval'),
    question: expected('question'),
    'approval-with-title': expected('approval-with-title'),
    'question-with-title': expected('question-with-title'),
  };
}
