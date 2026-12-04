/**
 * The CLI's exit for `destination_required` comes from `MEM_EXIT_BY_CODE` only (Issue #4354 PR1c, K6;
 * re-instruction 1, codex P2-6). In this file the table's value is replaced (here only, `vi.mock`):
 * the exit follows it, so a code path that answers 2 by itself would turn this red. The public value 2
 * stays fixed by the rows of `tests/unit/lib/mem/destination-rule-4354.test.ts` (entrance=cli).
 *
 * The server is a mocked fetch (the answer `memAddItem` gives a decision without a destination).
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockFetchResponse, restoreFetch } from '../../../helpers/mock-api';

/** Not 2 and not any other code's exit: only the table can make it. */
const { REPLACED } = vi.hoisted(() => ({ REPLACED: 97 }));

vi.mock('../../../../src/types/mem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/types/mem')>();
  return { ...actual, MEM_EXIT_BY_CODE: { ...actual.MEM_EXIT_BY_CODE, destination_required: REPLACED } };
});

import { createMemCommand, DESTINATION_RULE_HINTS } from '../../../../src/cli/commands/mem';
import { MEM_EXIT_BY_CODE } from '../../../../src/types/mem';

const SESSION_ENV = ['TMUX', 'TMUX_PANE', 'CM_WORKTREE_ID', 'CM_AGENT_WORKTREE_ID', 'CM_INSTANCE_ID', 'CM_AGENT_INSTANCE_ID', 'CM_CLI_TOOL', 'CM_AGENT_TOOL'];
let saved: Record<string, string | undefined>;
let exitCode: number | undefined;
let stderr: string[];
let stdout: string[];

beforeEach(() => {
  saved = {};
  for (const name of [...SESSION_ENV, 'CM_PORT']) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  process.env.CM_PORT = '39423';
  exitCode = undefined;
  stderr = [];
  stdout = [];
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code;
    throw new Error('process.exit');
  }) as never);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void stderr.push(args.join(' ')));
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void stdout.push(args.join(' ')));
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  restoreFetch();
  vi.restoreAllMocks();
});

async function run(...argv: string[]): Promise<number | undefined> {
  try {
    await createMemCommand().parseAsync(['node', 'mem', ...argv]);
  } catch (error) {
    if ((error as Error).message !== 'process.exit') throw error;
  }
  return exitCode;
}

describe('mem add: the exit of destination_required is the table’s', () => {
  it('the table replaced here (positive control of the mock)', () => {
    expect(MEM_EXIT_BY_CODE.destination_required).toBe(REPLACED);
  });

  it('a decision without a destination or an expiry → the exit the table names, the code and what to do', async () => {
    mockFetchResponse({ ok: false, code: 'destination_required', message: 'A decision needs a destination or an expiry', field: 'promoteTo' }, 400);
    const exit = await run('add', '--worktree', 'w', '--instance', 'claude', '--kind', 'decision', '--text', 't');
    expect(exit).toBe(REPLACED);
    const printed = stderr.join('\n');
    expect(printed).toContain('destination_required');
    expect(printed).toContain(DESTINATION_RULE_HINTS.destination_required);
  });

  it('--json carries the same exit', async () => {
    mockFetchResponse({ ok: false, code: 'destination_required', message: 'x', field: 'promoteTo' }, 400);
    expect(await run('add', '--worktree', 'w', '--instance', 'claude', '--kind', 'decision', '--text', 't', '--json')).toBe(REPLACED);
    expect(JSON.parse(stdout.join('\n'))).toMatchObject({ code: 'destination_required', exitCode: REPLACED });
  });
});
