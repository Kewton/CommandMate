/**
 * `commandmate attach` to a session whose owner the server could not ask tmux
 * about (Issue #5027).
 *
 * It is guarded as a session of an unknown owner is: read-only, and refused
 * where there is no read-only form. What changes is the reason it gives, which
 * must not be that the session is another server's.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockFetchSequence, restoreFetch } from '../../../helpers/mock-api';

/** Every tmux argv the command runs, in order. Nothing is started. */
const tmuxCalls: string[][] = [];

vi.mock('child_process', () => ({
  spawnSync: (_cmd: string, argv: string[]) => {
    tmuxCalls.push(argv);
    return { status: 0 };
  },
}));

const mockConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

/**
 * The first exit is where the command ends. The mock has to throw to stop it
 * there, and the command's own `catch` then reports that throw and exits again.
 */
let ended: { exit: unknown; stderr: string[] } | null = null;
vi.spyOn(process, 'exit').mockImplementation(((code?: unknown) => {
  ended ??= { exit: code, stderr: mockConsoleError.mock.calls.map((call) => String(call[0])) };
  throw new Error('process.exit');
}) as never);

const SESSION = 'mcbd-claude-wt1';
const TARGET = '=mcbd-claude-wt1:';
/** The name the server may use for the same worktree and tool. */
const NAMESPACED = 'mcbd-0a1b2c3d-claude-wt1';

const RESOLVED = {
  data: { cliToolId: 'claude', instanceId: 'claude', resolvedBy: 'worktree-default', conflict: null },
};

/** A roster that publishes no name, so the legacy one is opened. */
const NO_ROSTER = { data: {}, status: 200 };

/** The server's 409 when tmux did not say whose `sessionName` is. */
function unreadable(sessionName: string): { data: unknown; status: number } {
  return {
    data: {
      error: `Could not confirm which CommandMate server session "${sessionName}" belongs to (no answer from tmux)`,
      code: 'session_owned_by_other_server',
      sessionName,
      sessionPath: null,
      unreadable: true,
    },
    status: 409,
  };
}

const FOREIGN = {
  data: {
    error: 'tmux session "mcbd-claude-wt1" belongs to another CommandMate server',
    code: 'session_owned_by_other_server',
    sessionName: SESSION,
    sessionPath: '/other-server/wt1',
  },
  status: 409,
};

const NOT_CONFIRMED =
  'Could not confirm that session "mcbd-claude-wt1" is this CommandMate server\'s: ' +
  'the server got no answer from tmux. Try again in a moment.';

/** What a read-only attach to claude prints after its warning. */
const READ_ONLY_HINTS = [
  'Attaching to mcbd-claude-wt1 (claude). Detach with Ctrl+b then d.',
  'claude draws its transcript at the top of a 200x1000 canvas and its composer at the',
  'bottom, and tmux follows the cursor — so this attach shows the composer and blank rows,',
  'not the conversation. To read it:',
  '  prefix + g                                     popup, in this terminal',
  '  commandmate capture wt1 --pane --tail 80   without attaching',
  '  commandmate capture wt1 --pane --follow    live, without attaching',
  '  commandmate attach wt1 --live               re-lay-out to this terminal',
  'Read-only attach: tmux delivers no keys but the detach one, so prefix + g does NOT open',
  'the popup here. Read with `commandmate capture wt1 --pane --follow` in another terminal.',
  "Status without attaching:  tmux ls -F '#{session_name} #{@cm_status}'",
];

const LOOKED_UP = ['has-session', '-t', TARGET];
const ATTACHED_READ_ONLY = ['attach-session', '-r', '-t', TARGET];

async function attach(...argv: string[]): Promise<{ exit: unknown; stderr: string[]; tmux: string[][] }> {
  const { createAttachCommand } = await import('@/cli/commands/attach');
  try {
    await createAttachCommand().parseAsync(['node', 'attach', 'wt1', ...argv]);
  } catch (error) {
    if ((error as Error).message !== 'process.exit') throw error;
  }
  if (ended === null) throw new Error('前提: the command did not exit');
  return { ...ended, tmux: [...tmuxCalls] };
}

beforeEach(() => {
  ended = null;
  tmuxCalls.length = 0;
  delete process.env.TMUX;
});

afterEach(() => {
  restoreFetch();
  mockConsoleError.mockClear();
  delete process.env.TMUX;
});

describe('attach while the server cannot ask tmux whose session it is (Issue #5027)', () => {
  it('[先に赤] attaches read-only, and says that the owner could not be confirmed', async () => {
    mockFetchSequence([RESOLVED, NO_ROSTER, unreadable(SESSION)]);

    expect(await attach()).toStrictEqual({
      exit: 0,
      stderr: [
        `Warning: ${NOT_CONFIRMED}`,
        'Attaching READ-ONLY, so no key you type reaches it.',
        ...READ_ONLY_HINTS,
      ],
      tmux: [LOOKED_UP, ATTACHED_READ_ONLY],
    });
  });

  it('[先に赤] does not attach with --live, and says that the owner could not be confirmed', async () => {
    mockFetchSequence([RESOLVED, NO_ROSTER, unreadable(SESSION)]);

    expect(await attach('--live')).toStrictEqual({
      exit: 99,
      stderr: [`Error: ${NOT_CONFIRMED}`, '--live would re-lay that session out, so it was not attached.'],
      tmux: [LOOKED_UP],
    });
  });

  it('[先に赤] does not switch from inside tmux, and says that the owner could not be confirmed', async () => {
    process.env.TMUX = '/nonexistent-5027/tmux/default,123,0';
    mockFetchSequence([RESOLVED, NO_ROSTER, unreadable(SESSION)]);

    expect(await attach()).toStrictEqual({
      exit: 99,
      stderr: [
        `Error: ${NOT_CONFIRMED}`,
        'Inside tmux this client can only switch to it with keys enabled, so it was not switched. ' +
          'To look at it read-only, from a terminal outside tmux run:',
        "  tmux attach -r -t '=mcbd-claude-wt1:'",
      ],
      tmux: [LOOKED_UP],
    });
  });

  it('[対照] an answer about another name is still told as one, whatever it says of the owner', async () => {
    mockFetchSequence([RESOLVED, NO_ROSTER, unreadable(NAMESPACED)]);

    expect(await attach()).toStrictEqual({
      exit: 0,
      stderr: [
        'Warning: Could not confirm that tmux session "mcbd-claude-wt1" is this CommandMate server\'s: ' +
          'the server checked "mcbd-0a1b2c3d-claude-wt1", not that name.',
        'Attaching READ-ONLY, so no key you type reaches it.',
        ...READ_ONLY_HINTS,
      ],
      tmux: [LOOKED_UP, ATTACHED_READ_ONLY],
    });
  });

  it('[対照] another server is still named when the mark is anything but true', async () => {
    const answer = unreadable(SESSION);
    mockFetchSequence([RESOLVED, NO_ROSTER, { ...answer, data: { ...(answer.data as object), unreadable: 'true' } }]);

    expect(await attach()).toStrictEqual({
      exit: 0,
      stderr: [
        'Warning: tmux session "mcbd-claude-wt1" belongs to another CommandMate server.',
        'Attaching READ-ONLY, so no key you type reaches it. To work in it, use the server that started it.',
        ...READ_ONLY_HINTS,
      ],
      tmux: [LOOKED_UP, ATTACHED_READ_ONLY],
    });
  });

  it("[対照] another server's session is still told as one, with where it was started", async () => {
    mockFetchSequence([RESOLVED, NO_ROSTER, FOREIGN]);

    expect(await attach()).toStrictEqual({
      exit: 0,
      stderr: [
        'Warning: tmux session "mcbd-claude-wt1" belongs to another CommandMate server ' +
          '(it was started in /other-server/wt1).',
        'Attaching READ-ONLY, so no key you type reaches it. To work in it, use the server that started it.',
        ...READ_ONLY_HINTS,
      ],
      tmux: [LOOKED_UP, ATTACHED_READ_ONLY],
    });
  });
});
