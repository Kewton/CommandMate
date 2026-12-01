/**
 * Issue #4673 T-C1 (design v2 §4, I1): the CLI's `send` puts no `operationKey` on its `/send` — who
 * makes the CLI's key and how long it lives is #4466 PR3's to decide; until then the CLI's requests
 * are the keyless ones the server answers as today. Node's fetch does not resend a POST (RCA §2-3).
 *
 * Negative control: green before the fix, and it stays green after it.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mockFetchSequence, restoreFetch } from '../../../helpers/mock-api';

const mockExit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
  throw new Error(`exit ${code}`);
}) as never);
vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'error').mockImplementation(() => {});

afterEach(() => {
  restoreFetch();
  mockExit.mockClear();
});

type FetchCall = [string, { body?: string }];
const sendBodies = (): Array<Record<string, unknown>> =>
  (((global.fetch as ReturnType<typeof vi.fn> | undefined)?.mock.calls ?? []) as FetchCall[])
    .filter((entry) => String(entry[0]).includes('/send'))
    .map((entry) => JSON.parse(entry[1].body ?? '{}') as Record<string, unknown>);

async function runSend(argv: string[]): Promise<void> {
  const { createSendCommand } = await import('../../../../src/cli/commands/send');
  try {
    await createSendCommand().parseAsync(['node', 'send', ...argv]);
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith('exit '))) throw error;
  }
}

describe('[#4673 T-C1] commandmate send puts no operationKey on /send', () => {
  it.each([
    ['a plain send', ['wt1', 'hello', '--agent', 'claude']],
    ['a send with --no-brief', ['wt1', 'hello', '--agent', 'claude', '--no-brief']],
  ])('%s: the body has no operationKey', async (_name, argv) => {
    mockFetchSequence([{ data: { id: 1 }, status: 201 }]);
    await runSend(argv);

    const bodies = sendBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ content: 'hello', cliToolId: 'claude' });
    expect(bodies[0]).not.toHaveProperty('operationKey');
  });
});
