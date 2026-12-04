/**
 * `commandmate report generate --tool opencode-v2` (Issue #4712)
 *
 * The server now accepts `opencode-v2`, and the CLI keeps its own copy of the
 * allow-list, so the two must agree. This drives the CLI's real validation: a
 * v2 request is posted, and a made-up id is still refused with CONFIG_ERROR —
 * the existing default (`claude`) and exit codes are unchanged.
 *
 * @vitest-environment node
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { ExitCode } from '@/cli/types';
import { mockFetchResponse, restoreFetch, keepOffTheRealServer } from '../../helpers/mock-api';

keepOffTheRealServer();

const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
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
  it('A3: is accepted and posted to the API with tool opencode-v2', async () => {
    mockFetchResponse(reportResponse('opencode-v2'));

    const { createReportCommand } = await import('@/cli/commands/report');
    await createReportCommand().parseAsync(
      ['generate', '--date', '2026-08-25', '--tool', 'opencode-v2'],
      { from: 'user' },
    );

    expect(mockConsoleError).not.toHaveBeenCalledWith(
      expect.stringContaining('Invalid tool'),
    );
    expect(mockExit).not.toHaveBeenCalledWith(ExitCode.CONFIG_ERROR);
    const body = JSON.parse((global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
    expect(body.tool).toBe('opencode-v2');
  });

  it('A3: an unknown tool is still refused with CONFIG_ERROR', async () => {
    const { createReportCommand } = await import('@/cli/commands/report');
    await createReportCommand().parseAsync(
      ['generate', '--date', '2026-08-25', '--tool', 'opencode-v3'],
      { from: 'user' },
    );

    expect(mockConsoleError).toHaveBeenCalledWith(
      expect.stringContaining('Invalid tool'),
    );
    expect(mockExit).toHaveBeenCalledWith(ExitCode.CONFIG_ERROR);
  });
});
