/**
 * Issue #4684 PR2 (design `design-4684-pr2-s16.md` v2 §5・§6 T-C2, I3): `commandmate respond` sends no
 * `operationKey` on any of its routes — `/respond` (the id-less sole decision), `/prompt-response`
 * (the keystroke path) and `/prompt-response/strict` (its own `operationId`, Q4). The key is the
 * screen's (one press, one key); the CLI's is #4466 PR3's. Node's fetch does not resend a POST by
 * itself (#4673's experiment), so the CLI's request stays the keyless one the routes answer as today.
 *
 * Green before the fix (a negative control): red once a key is added to the CLI's body.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockFetchResponse, mockFetchSequence, restoreFetch } from '../../../helpers/mock-api';
import { pinSendOriginEnv } from './send-origin-env-4437';

pinSendOriginEnv();

const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
const mockConsoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
const mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

afterEach(() => {
  restoreFetch();
  mockExit.mockClear();
  mockConsoleLog.mockClear();
  mockConsoleError.mockClear();
});

/** `GET /current-output` as the server declares (or not) a per-decision id. */
function probe(eventIdentity: string | null) {
  return {
    data: {
      isRunning: true,
      structuredEvents: { source: { cliToolId: eventIdentity ? 'opencode' : 'claude', capabilities: { eventIdentity } } },
    },
  };
}

/** The POST bodies the command sent, by the URL's path. */
function posted(): Array<{ path: string; body: Record<string, unknown> }> {
  const calls = ((global.fetch as ReturnType<typeof vi.fn> | undefined)?.mock.calls ?? []) as Array<
    [string, { method?: string; body?: string } | undefined]
  >;
  return calls
    .filter((call) => call[1]?.method === 'POST')
    .map((call) => ({ path: new URL(String(call[0]), 'http://localhost').pathname, body: JSON.parse(call[1]?.body ?? '{}') }));
}

async function runRespond(argv: string[]): Promise<void> {
  const { createRespondCommand } = await import('../../../../src/cli/commands/respond');
  await createRespondCommand().parseAsync(['node', 'respond', ...argv]);
}

describe('[#4684 PR2 I3] T-C2: the CLI\'s respond carries no operationKey', () => {
  it('/respond (the sole decision, no id): one POST, no operationKey', async () => {
    mockFetchSequence([
      probe('permission-id'),
      { data: { success: true, answer: '1', resolved: { via: 'structured-decision', optionNumber: 1, optionLabel: 'Allow once', decisionId: 'per_1' } } },
    ]);

    await runRespond(['wt4684', '1']);

    const sent = posted();
    expect(sent.map((p) => p.path)).toEqual(['/api/worktrees/wt4684/respond']);
    expect(sent[0].body).not.toHaveProperty('operationKey');
  });

  it('/prompt-response (the keystroke path): one POST, no operationKey', async () => {
    mockFetchSequence([
      probe(null),
      { data: { success: true, answer: '1' } },
    ]);

    await runRespond(['wt4684', '1']);

    const sent = posted();
    expect(sent.map((p) => p.path)).toEqual(['/api/worktrees/wt4684/prompt-response']);
    expect(sent[0].body).not.toHaveProperty('operationKey');
  });

  it('/prompt-response/strict: its own operationId, no operationKey (Q4)', async () => {
    mockFetchResponse({
      strictRespond: 1,
      code: 0,
      delivery: 'sent',
      reason: null,
      message: 'Answered: the screen advanced.',
      expectedKind: 'antigravity-trust',
      observedKind: 'antigravity-trust',
      operationId: 'op-from-server',
      answer: { position: 1, label: 'Yes, I trust this folder' },
      keysSent: 1,
      outcome: 'advanced',
      replayed: false,
    });

    await runRespond(['wt4684', 'Yes', '--agent', 'antigravity', '--expect-screen', 'antigravity-trust', '--observation', 'po1.abc.def']);

    const sent = posted().filter((p) => !p.path.includes('/api/capabilities'));
    expect(sent.map((p) => p.path)).toEqual(['/api/worktrees/wt4684/prompt-response/strict']);
    expect(sent[0].body).toHaveProperty('operationId');
    expect(sent[0].body).not.toHaveProperty('operationKey');
  });
});
