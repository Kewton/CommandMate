/**
 * Issue #4421: when `commandmate mem` refuses, stderr says how to fix it and where to go —
 * the limit of a too_long, one fixed example for `invalid_close_when` required / bad_issue,
 * the length limits in `now|add --help`, and where mem is turned on (exit 50). stdout,
 * `--json`, `--quiet` and the exit codes do not change. The server is a mocked fetch.
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockFetchResponse, restoreFetch } from '../../../helpers/mock-api';
import {
  CLOSE_WHEN_HINTS,
  createMemCommand,
  MEM_ENABLE_ON_SCREEN_HINT,
  PROMOTE_TO_REFUSAL_HINTS,
} from '../../../../src/cli/commands/mem';
import { MEM_HELP_LIMITS } from '../../../../src/cli/types/mem-limits';
import { MEM_LIMITS } from '../../../../src/lib/mem/validate';
import { lookupPromoteRefusal } from '../../../../src/lib/promote/refusal-hints';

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
  process.env.CM_PORT = '39421';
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

const WRITE = ['--worktree', 'w', '--instance', 'claude'];

describe('S1: too_long prints the limit the server judged by', () => {
  it('limit=<n> is on the error line, and the text is not', async () => {
    mockFetchResponse({ ok: false, code: 'too_long', message: 'Too long', field: 'text', limit: MEM_LIMITS.nowText }, 400);
    expect(await run('now', 'SECRET-INPUT-VALUE', ...WRITE)).toBe(2);
    const printed = stderr.join('\n');
    expect(printed).toMatch(new RegExp(`^Error: too_long: Too long \\(field=text limit=${MEM_LIMITS.nowText}\\)$`, 'm'));
    expect(printed).not.toContain('SECRET-INPUT-VALUE');
    expect(stdout).toEqual([]);
  });

  it('(control) a body with no limit prints no limit=', async () => {
    mockFetchResponse({ ok: false, code: 'too_long', message: 'Too long', field: 'text' }, 400);
    expect(await run('now', 'x', ...WRITE)).toBe(2);
    expect(stderr.join('\n')).not.toContain('limit=');
  });

  it('--json carries the body as it is (no hint is added to stdout)', async () => {
    mockFetchResponse({ ok: false, code: 'too_long', message: 'Too long', field: 'text', limit: 1000 }, 400);
    expect(await run('add', '--kind', 'note', '--text', 'x', ...WRITE, '--json')).toBe(2);
    expect(JSON.parse(stdout.join('\n'))).toEqual({ ok: false, code: 'too_long', message: 'Too long', field: 'text', limit: 1000, exitCode: 2 });
    expect(stderr).toEqual([]);
  });
});

describe('S2・S3: invalid_close_when required / bad_issue print one fixed example', () => {
  it('required → the --close-when manual line', async () => {
    mockFetchResponse({ ok: false, code: 'invalid_close_when', message: 'x', field: 'closeWhen', reason: 'required' }, 400);
    expect(await run('add', '--kind', 'task', '--text', 't', ...WRITE)).toBe(2);
    const lines = stderr.join('\n').split('\n');
    expect(lines).toContain(CLOSE_WHEN_HINTS.required);
    expect(CLOSE_WHEN_HINTS.required).toContain('--close-when manual');
    expect(stdout).toEqual([]);
  });

  it('bad_issue → the issue:#123 line, without the refused value', async () => {
    mockFetchResponse({ ok: false, code: 'invalid_close_when', message: 'x', field: 'closeWhen', reason: 'bad_issue' }, 400);
    expect(await run('add', '--kind', 'task', '--text', 't', '--close-when', 'issue:REFUSED-VALUE', ...WRITE)).toBe(2);
    const printed = stderr.join('\n');
    expect(printed.split('\n')).toContain(CLOSE_WHEN_HINTS.bad_issue);
    expect(CLOSE_WHEN_HINTS.bad_issue).toContain('issue:#123');
    expect(printed).not.toContain('REFUSED-VALUE');
  });

  it('(control) another reason (bad_pr, #4764) prints neither line', async () => {
    mockFetchResponse({ ok: false, code: 'invalid_close_when', message: 'x', field: 'closeWhen', reason: 'bad_pr' }, 400);
    expect(await run('add', '--kind', 'task', '--text', 't', ...WRITE)).toBe(2);
    const printed = stderr.join('\n');
    expect(printed).not.toContain(CLOSE_WHEN_HINTS.required);
    expect(printed).not.toContain(CLOSE_WHEN_HINTS.bad_issue);
  });
});

describe('S4: now / add --help state the length limit', () => {
  const sub = (name: string) => createMemCommand().commands.find((command) => command.name() === name)!;

  it('the CLI copy of the limits is the server one', () => {
    expect(MEM_HELP_LIMITS.nowText).toBe(MEM_LIMITS.nowText);
    expect(MEM_HELP_LIMITS.text).toBe(MEM_LIMITS.text);
  });

  it('mem now --help names MEM_LIMITS.nowText, mem add --help MEM_LIMITS.text', () => {
    expect(sub('now').helpInformation()).toContain(`at most ${MEM_LIMITS.nowText} characters`);
    expect(sub('add').helpInformation()).toContain(`at most ${MEM_LIMITS.text} characters`);
  });
});

describe('S5・S6: exit 50 says where mem is turned on', () => {
  const disabled = { ok: false, code: 'disabled', mode: 'off', message: 'mem is off for this branch' };

  it('the line is fixed: the screen and its path, no server or id filled in', () => {
    expect(MEM_ENABLE_ON_SCREEN_HINT).toContain('Repositories → mem（<server>/repositories/<id>/mem）');
  });

  it('a write refused as disabled → exit 50, the line on stderr, nothing on stdout', async () => {
    mockFetchResponse(disabled, 409);
    expect(await run('now', 'x', ...WRITE)).toBe(50);
    expect(stderr.join('\n').split('\n')).toContain(MEM_ENABLE_ON_SCREEN_HINT);
    expect(stdout).toEqual([]);
  });

  it('--json: stdout is the body as it was, nothing on stderr', async () => {
    mockFetchResponse(disabled, 409);
    expect(await run('list', '--worktree', 'w', '--json')).toBe(50);
    expect(JSON.parse(stdout.join('\n'))).toEqual({ ...disabled, exitCode: 50 });
    expect(stderr).toEqual([]);
  });

  it('check --suggest: its own line carries the same hint, still one line, exit 50', async () => {
    mockFetchResponse({ ...disabled, mode: 'derived' }, 409);
    expect(await run('check', '--suggest', '--worktree', 'w', '--instance', 'claude')).toBe(50);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toContain('mode derived');
    expect(stderr[0]).toContain(MEM_ENABLE_ON_SCREEN_HINT);
    expect(stdout).toEqual([]);
  });

  it('check --suggest --quiet: exit 0, nothing on stdout, no hint (the entrance is unchanged)', async () => {
    mockFetchResponse({ ...disabled, mode: 'derived' }, 409);
    process.env.CM_WORKTREE_ID = 'w';
    process.env.CM_INSTANCE_ID = 'claude';
    expect(await run('check', '--suggest', '--quiet')).toBe(0);
    expect(stdout).toEqual([]);
    expect(stderr.join('\n')).not.toContain(MEM_ENABLE_ON_SCREEN_HINT);
  });

  it('(control) another refusal prints no screen line', async () => {
    mockFetchResponse({ ok: false, code: 'not_owner', message: 'x' }, 403);
    expect(await run('now', 'x', ...WRITE)).toBe(55);
    expect(stderr.join('\n')).not.toContain(MEM_ENABLE_ON_SCREEN_HINT);
  });
});

describe('S12: the CLI invalid_promote_to sentences come from the shared table', () => {
  it('the wording is the one #4354 shipped (moved to the table, not changed)', () => {
    expect(PROMOTE_TO_REFUSAL_HINTS).toEqual({
      agent_instructions:
        "An agent's instruction file (CLAUDE.md, AGENTS.md, .claude/ and the like) cannot be a destination: a decision an agent wrote is data, not an instruction. Choose a document under docs/ (path:docs/<name>.md) or issue:#N, and reflect it into the instruction file by hand.",
      git_dir: 'A path under .git cannot be a destination. Choose a document under docs/ (path:docs/<name>.md) or issue:#N.',
      not_markdown: 'A document destination must be a .md file (path:docs/<name>.md), or use issue:#N / pr:#N.',
      destination_removal: 'A destination cannot be removed. Replace it with another one (--promote-to issue:#N, pr:#N or path:docs/<name>.md).',
    });
  });

  it.each(['agent_instructions', 'git_dir', 'not_markdown', 'destination_removal'])('%s', (reason) => {
    expect(PROMOTE_TO_REFUSAL_HINTS[reason]).toBe(lookupPromoteRefusal('invalid_promote_to', reason).en);
  });
});
