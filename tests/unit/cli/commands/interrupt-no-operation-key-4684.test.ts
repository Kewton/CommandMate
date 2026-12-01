/**
 * Issue #4684 PR1 (design v2 §5・§6 T-C1, I3): `commandmate interrupt` sends no `operationKey`.
 * The key is the screen's (one press, one key); the CLI's key — how it is made and how long it
 * lives across its retries — is #4466 PR3's. Node's fetch does not resend a POST by itself (#4673's
 * experiment), so the CLI's request stays the keyless one the route answers as today.
 *
 * Green before the fix (a negative control): red once a key is added to the CLI's body.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockFetchResponse, restoreFetch } from '../../../helpers/mock-api';

const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
const mockConsoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
const mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

afterEach(() => {
  restoreFetch();
  mockExit.mockClear();
  mockConsoleLog.mockClear();
  mockConsoleError.mockClear();
});

const RESPONSE = {
  success: true,
  message: 'Interrupt sent to 1 session(s)',
  interrupted: [{ cliToolId: 'claude', instanceId: 'claude', sessionName: 'mcbd-claude-wt4684' }],
};

async function runInterrupt(args: string[]): Promise<Record<string, unknown>[]> {
  mockFetchResponse(RESPONSE);
  const { createInterruptCommand } = await import('../../../../src/cli/commands/interrupt');
  await createInterruptCommand().parseAsync(['node', 'interrupt', ...args]);
  const calls = ((global.fetch as ReturnType<typeof vi.fn> | undefined)?.mock.calls ?? []) as Array<
    [string, { method?: string; body?: string }]
  >;
  return calls
    .filter((call) => String(call[0]).includes('/interrupt'))
    .map((call) => JSON.parse(call[1].body ?? '{}') as Record<string, unknown>);
}

describe('[#4684 I3] T-C1: the CLI\'s interrupt carries no operationKey', () => {
  it.each([
    ['no --instance', ['wt4684']],
    ['--instance', ['wt4684', '--instance', 'claude-2']],
  ])('%s: one POST, and its body has no operationKey', async (_name, args) => {
    const bodies = await runInterrupt(args);

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty('operationKey');
  });
});
