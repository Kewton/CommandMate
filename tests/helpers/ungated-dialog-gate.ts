/**
 * Taking the Auto-Yes dialog gate off one tool, for the tests that are not about
 * the gate (Issue #3823).
 *
 * Since Issue #3822 claude and codex answer no bare `(y/n)` their own rules do
 * not vouch for. The tests of the poller's machinery — the typed answer, its
 * lock, its ledger, its failures — used one all the same, with the gate set back
 * by `CM_AUTOYES_DIALOG_GATE=<tool>=legacy`. That value is retired, so they take
 * the gate off here instead.
 *
 * Only `evaluateAutoYesDialogGate` is replaced, and only for the tools named:
 * it says what it says of a tool with no rules. Every other tool and every other
 * export of the module is the real one.
 *
 * ```ts
 * vi.mock('@/lib/polling/auto-yes-dialog-gate', async (importOriginal) =>
 *   (await import('@tests/helpers/ungated-dialog-gate')).withRemovableGate(await importOriginal()),
 * );
 * beforeEach(() => takeOffDialogGate('claude'));
 * afterEach(() => putBackDialogGate());
 * ```
 *
 * @module tests/helpers/ungated-dialog-gate
 */

import type { CLIToolType } from '@/lib/cli-tools/types';

type GateModule = typeof import('@/lib/polling/auto-yes-dialog-gate');

const ungated = new Set<CLIToolType | '*'>();

/** From now on the gate judges nothing of `tools`; `'*'` is every tool. */
export function takeOffDialogGate(...tools: Array<CLIToolType | '*'>): void {
  for (const tool of tools) ungated.add(tool);
}

/** The gate judges every tool again. */
export function putBackDialogGate(): void {
  ungated.clear();
}

/** The gate module as it is, but for the tools {@link takeOffDialogGate} names. */
export function withRemovableGate(actual: GateModule): GateModule {
  return {
    ...actual,
    evaluateAutoYesDialogGate: (tool, ...rest) =>
      ungated.has(tool) || ungated.has('*')
        ? { allowed: true, dialog: null, mode: 'legacy', gated: false }
        : actual.evaluateAutoYesDialogGate(tool, ...rest),
  };
}
