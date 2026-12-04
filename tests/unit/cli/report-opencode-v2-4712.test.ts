/**
 * `commandmate report generate --tool opencode-v2` (Issue #4712)
 *
 * The server now accepts `opencode-v2`, and the CLI keeps its own copy of the
 * allow-list, so the two must agree. This drives the CLI's real validation: a
 * v2 request is posted to the daily-summary route, and a made-up id is still
 * refused with CONFIG_ERROR — the existing default (`claude`) and exit codes
 * are unchanged.
 *
 * `process.exit` is mocked to throw, which is the only shape that models the
 * real call: it never returns. Without that, the refusal path would keep going
 * past the exit and send a request, and the test could not tell whether a
 * rejected tool sent anything.
 *
 * Invariants (PM 12-04, test discrimination): every observation is compared
 * whole — `fetch`, `process.exit`, `console.error` and `console.log` as their
 * entire `mock.calls`, the request body as the whole parsed JSON. The one
 * reduction is named where it happens: each request is mapped to its pathname,
 * method and parsed body (headers and origin are transport details). The
 * positive (`opencode-v2`) and the look-alike negative (`opencode-v3`) go
 * through the same `report generate` entry point.
 *
 * @vitest-environment node
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { ExitCode } from '@/cli/types';
import { mockFetchResponse, restoreFetch, keepOffTheRealServer } from '../../helpers/mock-api';

keepOffTheRealServer();

/** Thrown by the `process.exit` mock: the real call never returns either. */
class ExitHalt extends Error {
  constructor(public readonly code: number | undefined) {
    super(`process.exit(${String(code)})`);
    this.name = 'ExitHalt';
  }
}

const mockExit = vi
  .spyOn(process, 'exit')
  .mockImplementation(((code?: number) => {
    throw new ExitHalt(code);
  }) as never);
const mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
const mockConsoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});

afterEach(() => {
  restoreFetch();
  mockExit.mockClear();
  mockConsoleError.mockClear();
  mockConsoleLog.mockClear();
});

function reportResponse(tool: string) {
  return {
    report: {
      date: '2026-08-25',
      content: 'hello-4712 report body',
      generatedByTool: tool,
      model: null,
      createdAt: '2026-08-25T10:00:00.000Z',
      updatedAt: '2026-08-25T10:00:00.000Z',
    },
    generated: true,
  };
}

describe('report generate --tool opencode-v2 (Issue #4712)', () => {
  it('A3: posts exactly one request to /api/daily-summary with { date, tool }', async () => {
    mockFetchResponse(reportResponse('opencode-v2'));

    const { createReportCommand } = await import('@/cli/commands/report');
    // Rejects only on the mocked exit; success must not reach it.
    await createReportCommand().parseAsync(
      ['generate', '--date', '2026-08-25', '--tool', 'opencode-v2'],
      { from: 'user' },
    );

    // The whole array of stderr calls: success prints nothing to stderr, so any
    // further element (a warning, a refusal, the catch's own line) fails here.
    expect(mockConsoleError.mock.calls).toEqual([]);
    expect(mockExit.mock.calls).toEqual([]);
    // The whole stdout list: the saved report body, once.
    expect(mockConsoleLog.mock.calls).toEqual([['hello-4712 report body']]);

    // The whole array of requests, reduced to the observable parts: the
    // pathname and the parsed body. `headers` (the auth header) and the origin
    // are excluded on purpose — the first is transport, the second depends on
    // the resolved base URL.
    const calls = (
      (global.fetch as ReturnType<typeof vi.fn>).mock.calls as [string, RequestInit][]
    ).map(([url, init]) => [
      new URL(String(url)).pathname,
      { method: init.method, body: JSON.parse(String(init.body)) },
    ]);
    expect(calls).toEqual([
      ['/api/daily-summary', { method: 'POST', body: { date: '2026-08-25', tool: 'opencode-v2' } }],
    ]);
  });

  it('A3: an unknown tool is refused with CONFIG_ERROR and sends nothing', async () => {
    const { createReportCommand } = await import('@/cli/commands/report');
    // The real `process.exit` ends the command; the throwing mock models "does
    // not return". The command's own catch then calls exit again with 99, which
    // a real process never reaches — so both calls are compared as a whole and
    // the second one is named here as a mock-only artifact.
    await expect(
      createReportCommand().parseAsync(
        ['generate', '--date', '2026-08-25', '--tool', 'opencode-v3'],
        { from: 'user' },
      ),
    ).rejects.toThrow(new ExitHalt(ExitCode.UNEXPECTED_ERROR));

    expect(mockExit.mock.calls).toEqual([[ExitCode.CONFIG_ERROR], [ExitCode.UNEXPECTED_ERROR]]);
    // The first line is the refusal, in full; the second is the catch reporting
    // the mocked exit that threw (a real process would already have ended).
    expect(mockConsoleError.mock.calls).toEqual([
      [
        'Error: Invalid tool. Must be one of: claude, codex, copilot, antigravity, opencode, opencode-v2',
      ],
      ['Error: process.exit(2)'],
    ]);
    // A refused tool must not reach the API, and prints nothing to stdout.
    expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls).toEqual([]);
    expect(mockConsoleLog.mock.calls).toEqual([]);
  });
});
