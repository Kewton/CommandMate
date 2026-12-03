/**
 * The terminal SURFACE of every CLI tool, in one table (Issue #4703, K13).
 *
 * ## What was wrong
 *
 * How a tool's pane is laid out (does it compact blank rows? does it keep its own
 * frame width on a phone? does the pane auto-follow? does the roster read its
 * event sources?) used to be written as `cliToolId === 'opencode'` comparisons
 * and "in this set means yes" collections scattered across
 * `terminal-display-compaction.ts`, three `disableAutoFollow` declarations and
 * `AgentInstancesPane`. Every one of them defaulted to "no", so adding a tool
 * silently got the "not V1" treatment and nothing went red. opencode-v2
 * (#2934–#2935) is exactly that: same full-screen TUI as V1, but every surface
 * decision fell through to the default (K13 §2).
 *
 * ## The shape that prevents a repeat
 *
 * `TERMINAL_SURFACE_SPECS` is `Readonly<Record<CLIToolType, TerminalSurfaceSpec>>`,
 * the same "add a tool and the type demands a row" mechanism `composer-spec`,
 * `liveness-spec` and `cli-patterns` already use. There is no "not in the set
 * means no" default: a tool must be given a value for every column, and every
 * row carries a `source` — the measurement (Issue + fixture) it rests on, or the
 * reason it is not measured. "Unmeasured" is written down, not implied by
 * absence.
 *
 * The three collections that used to live in `terminal-display-compaction.ts`
 * were folded into this table; that module now only reads it. The three
 * `disableAutoFollow` sites and the roster's event-source gate read
 * {@link shouldDisableAutoFollow} / {@link hasSubscriptionSource} instead of
 * naming a tool.
 *
 * Not here: `resolveCaptureSpec(...).statusLines` (#4707-4, S18) — that is the
 * detection input, not display, and it lives in `src/lib/cli-tools/**`.
 *
 * @module config/terminal-surface-spec
 */

import type { CLIToolType } from '@/lib/cli-tools/types';
import type { TerminalWrapMode } from './terminal-display-compaction';

/** Every terminal-surface decision for one CLI tool. */
export interface TerminalSurfaceSpec {
  /** Collapse runs of layout-only blank rows for display (Issue #1172). */
  compactTuiLayoutPadding: boolean;
  /** Keep visually-blank rows that paint a background colour (Issue #2049). */
  preservePaintedPanelRows: boolean;
  /** How the MOBILE pane lays the frame out horizontally (Issue #2047). */
  mobileWrapMode: TerminalWrapMode;
  /**
   * Disable auto-follow so the top of a full-screen TUI (its menus) stays in
   * view (Issue #379). Read by every pane that renders a captured frame.
   */
  disableAutoFollow: boolean;
  /**
   * Whether the app reads this tool's agent EVENT SOURCE (Issue #2054). True for
   * tools whose source is a real `pull` subscription: only those can report a
   * `liveness` / `degradedReason`, so only those are worth polling for. Every
   * push (hook) source answers `unknown` by construction.
   */
  hasSubscriptionSource: boolean;
  /**
   * Where each value came from: an Issue and a fixture, or the reason the tool
   * is NOT measured. Required so "measured to be no" and "never measured" can
   * never read the same (K13 §2).
   */
  source: string;
}

/**
 * One row per CLI tool. `Record<CLIToolType, …>` rather than a set, so a tool
 * added to `CLI_TOOL_IDS` without a row here fails `tsc`.
 */
export const TERMINAL_SURFACE_SPECS: Readonly<Record<CLIToolType, TerminalSurfaceSpec>> = {
  claude: {
    compactTuiLayoutPadding: true,
    preservePaintedPanelRows: false,
    mobileWrapMode: 'viewport',
    disableAutoFollow: false,
    hasSubscriptionSource: false,
    source:
      'compact: #1172 (1000-row pane, content top / task panel bottom). painted row: overlays drawn with box glyphs (#2049). phone: not measured. auto-follow: #1268 alternate screen but not a #379 menu TUI. source: push hook (#1759).',
  },
  codex: {
    compactTuiLayoutPadding: true,
    preservePaintedPanelRows: false,
    mobileWrapMode: 'viewport',
    disableAutoFollow: false,
    hasSubscriptionSource: false,
    source:
      'compact: #1172 (padded 1000-row pane). painted row: none (#2049). phone: not measured. auto-follow: #379 is opencode/copilot only. source: push hook (#1759).',
  },
  gemini: {
    compactTuiLayoutPadding: false,
    preservePaintedPanelRows: false,
    mobileWrapMode: 'viewport',
    disableAutoFollow: false,
    hasSubscriptionSource: false,
    source:
      'not in the compaction policy, no measurement justifies it (#2049 acceptance). phone: not measured. source: push hook (#1759).',
  },
  'vibe-local': {
    compactTuiLayoutPadding: false,
    preservePaintedPanelRows: false,
    mobileWrapMode: 'viewport',
    disableAutoFollow: false,
    hasSubscriptionSource: false,
    source:
      'not in the compaction policy (#2049 acceptance). phone: not measured. source: no registered source (legacy push).',
  },
  opencode: {
    compactTuiLayoutPadding: true,
    preservePaintedPanelRows: true,
    mobileWrapMode: 'frame',
    disableAutoFollow: true,
    hasSubscriptionSource: true,
    source:
      'compact/painted: #2049 @1.18.22 (pane 200, idle 185 blank; ctrl+p / model picker paint blank bands under ESC[48;2;20;20;20m). phone frame: #2047 (pane pinned to OPENCODE_PANE_WIDTH 80). auto-follow: #379. source: pull sse (#1759, opencodeAgentEventSource).',
  },
  copilot: {
    compactTuiLayoutPadding: false,
    preservePaintedPanelRows: false,
    mobileWrapMode: 'viewport',
    disableAutoFollow: true,
    hasSubscriptionSource: false,
    source:
      'not in the compaction policy (#2049 acceptance "copilot unchanged"). phone: not measured. auto-follow: #379. source: push hook (#1759).',
  },
  antigravity: {
    compactTuiLayoutPadding: true,
    preservePaintedPanelRows: false,
    mobileWrapMode: 'viewport',
    disableAutoFollow: false,
    hasSubscriptionSource: false,
    source:
      'compact: #3809 (agy 1.4.2 top-anchored 200x1000, ~970 blank, prompt-observation-3797). painted row: none painted (#4000 measurement). phone: not measured. source: push hook (#1759).',
  },
  'command-code': {
    compactTuiLayoutPadding: true,
    preservePaintedPanelRows: true,
    mobileWrapMode: 'viewport',
    disableAutoFollow: false,
    hasSubscriptionSource: false,
    source:
      'compact/painted: #4000 (top-anchored 200x1000; logo bands under ESC[48;5;60m, command-code-plan-review-4000). phone: not measured. source: push hook (#2251).',
  },
  'opencode-v2': {
    // Q1 (person's approval, unapproved): the desired values are true / true /
    // 'frame' — measured like V1 in K13 §3-2 (opencode-v2-live-2934 boot-idle 189
    // of 200 blank; opencode-v2-agent-mode-3038 palette painted bands; the same
    // 80-column pane as v1). They are NOT taken yet: they would change the
    // expectations of tests/unit/config/terminal-display-compaction-2049.test.ts
    // `:27-31` / `:35-53`, which must stay byte-for-byte as they are.
    compactTuiLayoutPadding: false,
    preservePaintedPanelRows: false,
    mobileWrapMode: 'viewport',
    disableAutoFollow: true,
    hasSubscriptionSource: true,
    source:
      'compact/painted/phone: SHIPPED as false/false/viewport; desired true/true/frame like V1 (#2934 same toolkit) held for Q1 (#4703). auto-follow: #2934 alternate screen, same as v1. source: pull sse (#1759, opencodeV2AgentEventSource).',
  },
};

/**
 * The surface spec for one tool.
 *
 * @param cliToolId - The tool rendered / listed.
 * @returns Its {@link TerminalSurfaceSpec}
 */
export function getTerminalSurfaceSpec(cliToolId: CLIToolType): TerminalSurfaceSpec {
  return TERMINAL_SURFACE_SPECS[cliToolId];
}

/**
 * Whether a pane showing this tool must NOT auto-follow new content (Issue #379).
 *
 * The one home for the three former `cliToolId === 'opencode' || cliToolId ===
 * 'copilot'` declarations (SessionTile, TerminalSplitPaneContent,
 * useWorktreeDetailController).
 *
 * @param cliToolId - The tool in the pane.
 * @returns True when the top of the frame must stay in view.
 */
export function shouldDisableAutoFollow(cliToolId: CLIToolType): boolean {
  return TERMINAL_SURFACE_SPECS[cliToolId].disableAutoFollow;
}

/**
 * Whether the app reads this tool's agent event source (Issue #2054).
 *
 * The former `inst.cliTool === 'opencode'` gate in AgentInstancesPane: only a
 * `pull` source can be `degraded`, so only those are worth polling.
 *
 * @param cliToolId - The tool backing an instance.
 * @returns True when the tool's source is a real subscription.
 */
export function hasSubscriptionSource(cliToolId: CLIToolType): boolean {
  return TERMINAL_SURFACE_SPECS[cliToolId].hasSubscriptionSource;
}
