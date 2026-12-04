/**
 * `commandmate mem update` and Issue #4354 PR1b (design §4.4, D8): `--promote-to`・`--quote`・
 * `--quote-at` are sent as given — an empty destination and one of the quote pair alone too —
 * and the server's one place judges them. The refusal of a removed destination exits 2 and says
 * what to do. The server is a mocked fetch (its answers as `memUpdateItem` gives them; the table
 * `tests/unit/lib/mem/update-fields-4354.test.ts` runs the real route behind the CLI).
 *
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockFetchResponse, restoreFetch } from '../../../helpers/mock-api';
import { createMemCommand, PROMOTE_TO_REFUSAL_HINTS } from '../../../../src/cli/commands/mem';

const SESSION_ENV = ['TMUX', 'TMUX_PANE', 'CM_WORKTREE_ID', 'CM_AGENT_WORKTREE_ID', 'CM_INSTANCE_ID', 'CM_AGENT_INSTANCE_ID', 'CM_CLI_TOOL', 'CM_AGENT_TOOL'];
let saved: Record<string, string | undefined>;
let exitCode: number | undefined;
let stderr: string[];

beforeEach(() => {
  saved = {};
  for (const name of [...SESSION_ENV, 'CM_PORT']) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  process.env.CM_PORT = '39421';
  exitCode = undefined;
  stderr = [];
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code;
    throw new Error('process.exit');
  }) as never);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void stderr.push(args.join(' ')));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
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

const ITEM = {
  id: 'i-1',
  kind: 'decision',
  state: 'open',
  text: '決定',
  closeWhen: null,
  promoteTo: 'issue:#7',
  owner: { repositoryId: 'r', branch: 'main', worktreeId: 'w', instanceId: 'claude' },
  createdBy: 'agent',
  updatedBy: 'agent',
  version: 2,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

/** The body the CLI sent with its PATCH. */
function sentBody(): Record<string, unknown> {
  const calls = (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === 'PATCH');
  expect(calls).toHaveLength(1);
  return JSON.parse(String((calls[0][1] as RequestInit).body)) as Record<string, unknown>;
}

const update = (...flags: string[]) => run('update', 'i-1', '--worktree', 'w', '--instance', 'claude', '--if-version', '1', ...flags);

describe('mem update: the new fields are sent as given (D8)', () => {
  it.each([
    [['--promote-to', 'issue:#7'], { promoteTo: 'issue:#7' }],
    [['--promote-to', ''], { promoteTo: '' }],
    [['--quote', '言ったこと', '--quote-at', '2026-12-05T09:00:00+09:00'], { quote: '言ったこと', quoteAt: '2026-12-05T09:00:00+09:00' }],
    [['--quote-at', '2026-12-05T09:00:00+09:00'], { quoteAt: '2026-12-05T09:00:00+09:00' }],
    [['--quote', '言ったこと'], { quote: '言ったこと' }],
  ] as const)('%j → the body carries %j', async (flags, fields) => {
    mockFetchResponse({ ok: true, item: ITEM, replayed: false, warnings: [] }, 201);
    expect(await update(...flags)).toBe(0);
    expect(sentBody()).toEqual({ instanceId: 'claude', ifVersion: 1, ...fields });
  });

  it('(control) an update without them sends the body it sent before (no new key)', async () => {
    mockFetchResponse({ ok: true, item: ITEM, replayed: false, warnings: [] }, 201);
    expect(await update('--text', '新しい本文', '--evidence', 'issue:#5')).toBe(0);
    expect(sentBody()).toEqual({ instanceId: 'claude', ifVersion: 1, text: '新しい本文', evidence: ['issue:#5'] });
  });
});

describe('mem update: a removed destination is refused by the server (exit 2, what to do)', () => {
  it('destination_removal → exit 2, the code, the reason and the hint', async () => {
    mockFetchResponse(
      { ok: false, code: 'invalid_promote_to', message: 'The promote destination is not valid', field: 'promoteTo', reason: 'destination_removal' },
      400
    );
    expect(await update('--promote-to', '')).toBe(2);
    const printed = stderr.join('\n');
    expect(printed).toContain('invalid_promote_to');
    expect(printed).toContain('reason=destination_removal');
    expect(printed).toContain(PROMOTE_TO_REFUSAL_HINTS.destination_removal);
    expect(PROMOTE_TO_REFUSAL_HINTS.destination_removal).toMatch(/--promote-to issue:#N/);
  });
});
