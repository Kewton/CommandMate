/**
 * Issue #4490 PR1 (design §6): the CLI shows the 410 of a record whose worktree
 * was deleted through its existing error display — the API's text, verbatim.
 *
 * @vitest-environment node
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mockFetchResponse, restoreFetch } from '../../../helpers/mock-api';
import {
  WORKTREE_DELETED_CODE,
  WORKTREE_DELETED_ERROR,
  worktreeDeletedBody,
} from '../../../../src/lib/db/archived-record';
import { WORKTREE_DELETED_ERROR_CODE } from '../../../../src/cli/utils/api-client-errors';

const mockExit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
vi.spyOn(console, 'log').mockImplementation(() => {});
const mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

afterEach(() => {
  restoreFetch();
  mockExit.mockClear();
  mockConsoleError.mockClear();
});

describe('#4490: task show on a task of a deleted worktree', () => {
  it("the CLI's code mirrors the server's", () => {
    expect(WORKTREE_DELETED_ERROR_CODE).toBe(WORKTREE_DELETED_CODE);
  });


  it('prints the 410 text through the existing error display and exits non-zero', async () => {
    mockFetchResponse(worktreeDeletedBody(), 410);
    const { createTaskCommand } = await import('../../../../src/cli/commands/task');
    await createTaskCommand().parseAsync(['node', 'task', 'show', '11111111-2222-4333-8444-555555555555']);

    const errors = mockConsoleError.mock.calls.map((call) => String(call[0])).join('\n');
    expect(errors).toContain(WORKTREE_DELETED_ERROR);
    expect(mockExit).toHaveBeenCalled();
    expect(mockExit.mock.calls[0][0]).not.toBe(0);
  });

  it('negative control: another 410 keeps the default wording', async () => {
    mockFetchResponse({ error: 'gone' }, 410);
    const { createTaskCommand } = await import('../../../../src/cli/commands/task');
    await createTaskCommand().parseAsync(['node', 'task', 'show', '11111111-2222-4333-8444-555555555555']);
    const errors = mockConsoleError.mock.calls.map((call) => String(call[0])).join('\n');
    expect(errors).toContain('Unexpected HTTP status: 410');
  });
});
