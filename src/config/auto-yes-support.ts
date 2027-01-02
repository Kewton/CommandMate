/**
 * The tools Auto-Yes does not support (Issue #3823).
 *
 * gemini and vibe-local have no rules that tell one of their confirmations from
 * text of the same shape, so an answer to one would be a guess. Auto-Yes sends
 * them nothing and leaves the confirmation to a person; turning it on is still
 * accepted, and every surface says that it does not answer.
 *
 * A property of the tool, not a setting: no environment variable and no contract
 * changes it. No imports, so the browser can read it too.
 *
 * @module config/auto-yes-support
 */

export const AUTO_YES_UNSUPPORTED_TOOLS: ReadonlySet<string> = new Set(['gemini', 'vibe-local']);

/** Whether Auto-Yes leaves every confirmation of `tool` to a person. */
export function isAutoYesUnsupported(tool: string | null | undefined): boolean {
  return typeof tool === 'string' && AUTO_YES_UNSUPPORTED_TOOLS.has(tool);
}
