/**
 * The shapes an answer of tmux can have, one by one (Issue #5027).
 *
 * The table next door asks every reader about every answer. These are the
 * cases that need a particular text: columns that are missing or odd, output
 * that broke off half way, a blank screen as a real tmux prints it. The last
 * group runs real children (Node itself, never tmux) and shows that the
 * stand-in's two timeouts are the two Node really reports.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface TmuxCall {
  subcommand: string;
  argv: string[];
}

/** `null` = the stand-in does not know this command, and fails it. */
type Reply = { ok: true; stdout: string; killed: boolean } | { ok: false; stderr: string } | null;

type ExecPromise = Promise<{ stdout: string; stderr: string }> & { child: { killed: boolean } };

const rig = vi.hoisted(() => {
  function resolved(stdout: string, killed: boolean): ExecPromise {
    return Object.assign(Promise.resolve({ stdout, stderr: '' }), { child: { killed } });
  }

  function rejected(code: string | number, stderr: string): ExecPromise {
    const error = Object.assign(new Error(`Command failed\n${stderr}`), {
      code,
      signal: null,
      killed: false,
      stdout: '',
      stderr,
    });
    const promise: Promise<{ stdout: string; stderr: string }> = Promise.reject(error);
    return Object.assign(promise, { child: { killed: false } });
  }

  return {
    resolved,
    rejected,
    /** Every tmux command asked for, in order. */
    calls: [] as TmuxCall[],
    /** Commands the stand-in does not know. They are failed, never run. */
    unknown: [] as string[],
    /**
     * False = the client's locale is not UTF-8 (`LC_ALL=C`, or none at all):
     * tmux then prints `_` for every tab (measured on tmux 3.5a).
     */
    utf8: true,
    /** Set per test. */
    respond: (_call: TmuxCall): Reply => null,
  };
});

vi.mock('child_process', async (importOriginal) => {
  const { promisify } = await import('util');
  // Every other way to start a process is refused by the shared stand-in.
  const { fakeChildProcess } = await import('@tests/unit/guards/fake-tmux-child-process');
  const base = await fakeChildProcess(importOriginal);

  const run = (file: string, argv: string[]): ExecPromise => {
    if (file !== 'tmux' && !file.endsWith('/tmux')) {
      rig.unknown.push([file, ...argv].join(' '));
      return rig.rejected('ENOENT', `spawn ${file} ENOENT`);
    }
    const call: TmuxCall = { subcommand: argv[0] ?? '', argv };
    rig.calls.push(call);
    const reply = rig.respond(call);
    if (reply === null) {
      rig.unknown.push(argv.join(' '));
      return rig.rejected(1, `unknown command: ${call.subcommand}`);
    }
    if (!reply.ok) return rig.rejected(1, reply.stderr);
    // The formats are filled in by now, as tmux does it: a tab of a value goes too.
    return rig.resolved(rig.utf8 ? reply.stdout : reply.stdout.replace(/\t/g, '_'), reply.killed);
  };

  const baseExecFile = base.execFile as (...args: unknown[]) => unknown;
  const baseExec = base.exec as (...args: unknown[]) => unknown;
  const execFile = Object.assign((...args: unknown[]) => baseExecFile(...args), {
    [promisify.custom]: (file: unknown, argv: unknown) =>
      run(String(file), Array.isArray(argv) ? argv.map(String) : []),
  });
  const exec = Object.assign((...args: unknown[]) => baseExec(...args), {
    [promisify.custom]: (command: unknown) => {
      if (String(command).trim() === 'which claude') return rig.resolved('/usr/local/bin/claude\n', false);
      const [file = '', ...argv] = String(command).trim().split(/\s+/);
      return run(file, argv);
    },
  });
  return { ...base, execFile, exec, default: { ...base, execFile, exec } };
});

import { promisify } from 'util';
import { resolveSessionName, setActiveSessionNamespace } from '@/lib/cli-tools/session-name';
import { clearCachedClaudePath, startClaudeSession } from '@/lib/session/claude-session';
import { checkSessionOwnership, resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { listSessions } from '@/lib/tmux/tmux';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';

registerIsolatedAgentHooksDir('tmux-answer-5027');

const WORKTREE_ID = 'wt-5027';
const WORKTREE_PATH = '/nonexistent-5027/this-server/wt-5027';
const OTHER_PATH = '/nonexistent-5027/other-server/wt-5027';
const SESSION_NAME = resolveSessionName('claude', WORKTREE_ID);

/** The columns tmux fills a format with, before a test changes one. */
const COLUMNS: Record<string, string> = {
  session_name: SESSION_NAME,
  session_id: '$1',
  session_path: WORKTREE_PATH,
  session_windows: '1',
  session_attached: '0',
  pid: '4242',
  window_width: '200',
  window_height: '1000',
};

function fill(format: string, columns: Record<string, string>): string {
  return format.replace(/#\{([a-z_]+)\}/g, (_match, key: string) => columns[key] ?? '');
}

function answered(stdout: string): Reply {
  return { ok: true, stdout, killed: false };
}

/** What arrived before Node ended the child: exit 0, text, and `killed`. */
function brokenOff(stdout: string): Reply {
  return { ok: true, stdout, killed: true };
}

/** The session is there, and its formats are filled from `columns`. */
function sessionWith(columns: Record<string, string>): (call: TmuxCall) => Reply {
  return (call) => {
    if (call.subcommand === 'has-session') return answered('');
    if (call.subcommand === 'display-message') {
      return answered(`${fill(call.argv[call.argv.length - 1] ?? '', columns)}\n`);
    }
    if (call.subcommand === 'list-sessions') {
      return answered(`${fill(call.argv[call.argv.indexOf('-F') + 1] ?? '', columns)}\n`);
    }
    return null;
  };
}

/** Start claude over a session of this worktree whose screen reads `screen`; a create always fails. */
async function startOver(screen: Reply): Promise<{ outcome: string; kills: number; creates: number }> {
  const session = sessionWith(COLUMNS);
  rig.respond = (call) => {
    if (call.subcommand === 'capture-pane') return screen;
    if (call.subcommand === 'kill-session') return answered('');
    if (call.subcommand === 'new-session') return { ok: false, stderr: 'create session failed' };
    return session(call);
  };
  const outcome = await startClaudeSession({ worktreeId: WORKTREE_ID, worktreePath: WORKTREE_PATH }).then(
    () => 'returned',
    () => 'threw'
  );
  const count = (subcommand: string) => rig.calls.filter((call) => call.subcommand === subcommand).length;
  return { outcome, kills: count('kill-session'), creates: count('new-session') };
}

beforeEach(() => {
  rig.calls.length = 0;
  rig.unknown.length = 0;
  rig.utf8 = true;
  rig.respond = () => null;
  vi.stubEnv('CLAUDE_PATH', '');
  setActiveSessionNamespace(null);
  clearCachedClaudePath();
  resetForeignSessionWarningsForTesting();
});

afterEach(() => {
  clearCachedClaudePath();
  vi.unstubAllEnvs();
});

describe('whose session it is, by the columns tmux filled in (Issue #5027)', () => {
  const UNREADABLE = { verdict: 'foreign', sessionPath: null, unreadable: true };

  it('keeps a tab and a trailing space of the path, so the session is this worktree\'s', async () => {
    const oddPath = '/nonexistent-5027/this\tserver/wt-5027 ';
    rig.respond = sessionWith({ ...COLUMNS, session_path: oddPath });
    expect(await checkSessionOwnership(SESSION_NAME, oddPath)).toStrictEqual({
      verdict: 'owned',
      sessionPath: oddPath,
    });
  });

  it('a path without a session ID is an answer that cannot be read', async () => {
    rig.respond = sessionWith({ ...COLUMNS, session_id: '' });
    expect(await checkSessionOwnership(SESSION_NAME, WORKTREE_PATH)).toStrictEqual(UNREADABLE);
  });

  it('an empty server pid is an answer that cannot be read', async () => {
    rig.respond = sessionWith({ ...COLUMNS, pid: '' });
    expect(await checkSessionOwnership(SESSION_NAME, WORKTREE_PATH)).toStrictEqual(UNREADABLE);
  });

  it('a session ID that is not $ and digits is an answer that cannot be read', async () => {
    rig.respond = sessionWith({ ...COLUMNS, session_id: 'one' });
    expect(await checkSessionOwnership(SESSION_NAME, WORKTREE_PATH)).toStrictEqual(UNREADABLE);
  });

  it('[対照] a session with no path is foreign, and was read', async () => {
    rig.respond = sessionWith({ ...COLUMNS, session_path: '' });
    expect(await checkSessionOwnership(SESSION_NAME, WORKTREE_PATH)).toStrictEqual({
      verdict: 'foreign',
      sessionPath: null,
    });
  });

  it('[対照] a session of another path is foreign, and says which path', async () => {
    rig.respond = sessionWith({ ...COLUMNS, session_path: OTHER_PATH });
    expect(await checkSessionOwnership(SESSION_NAME, WORKTREE_PATH)).toStrictEqual({
      verdict: 'foreign',
      sessionPath: OTHER_PATH,
    });
  });
});

describe('whose session it is, where the locale is not UTF-8 (Issue #5027)', () => {
  beforeEach(() => {
    rig.utf8 = false;
  });

  it('[先に赤] a session of this path is this worktree\'s', async () => {
    rig.respond = sessionWith(COLUMNS);
    expect(await checkSessionOwnership(SESSION_NAME, WORKTREE_PATH)).toStrictEqual({
      verdict: 'owned',
      sessionPath: WORKTREE_PATH,
    });
  });

  it('[先に赤] a session of another path is foreign, and was read', async () => {
    rig.respond = sessionWith({ ...COLUMNS, session_path: OTHER_PATH });
    expect(await checkSessionOwnership(SESSION_NAME, WORKTREE_PATH)).toStrictEqual({
      verdict: 'foreign',
      sessionPath: OTHER_PATH,
    });
  });

  it('[先に赤] a name with no session is absent', async () => {
    // `display-message` exits 0 for an unknown name, with only the server's pid filled in.
    const nothing = sessionWith({ pid: COLUMNS.pid });
    rig.respond = (call) =>
      call.subcommand === 'has-session'
        ? { ok: false, stderr: `can't find session: ${SESSION_NAME}` }
        : nothing(call);
    expect(await checkSessionOwnership(SESSION_NAME, WORKTREE_PATH)).toStrictEqual({
      verdict: 'absent',
      sessionPath: null,
    });
  });

  it('[先に赤] keeps the colons and the spaces of the path', async () => {
    const oddPath = '/nonexistent-5027/this:server/my repo:2/wt-5027 ';
    rig.respond = sessionWith({ ...COLUMNS, session_path: oddPath });
    expect(await checkSessionOwnership(SESSION_NAME, oddPath)).toStrictEqual({
      verdict: 'owned',
      sessionPath: oddPath,
    });
  });
});

describe('output that arrived before the child was ended is not an answer (Issue #5027)', () => {
  it('one good line of the session list is not the list', async () => {
    rig.respond = (call) =>
      call.subcommand === 'list-sessions'
        ? brokenOff(`${fill(call.argv[call.argv.indexOf('-F') + 1] ?? '', COLUMNS)}\n`)
        : null;
    const outcome = await listSessions().then(
      (sessions) => `${sessions.length} session(s)`,
      () => 'threw'
    );
    expect(outcome).toBe('threw');
  });

  it('one good line about the owner is not the owner', async () => {
    const session = sessionWith(COLUMNS);
    rig.respond = (call) =>
      call.subcommand === 'display-message'
        ? brokenOff(`${fill(call.argv[call.argv.length - 1] ?? '', COLUMNS)}\n`)
        : session(call);
    expect(await checkSessionOwnership(SESSION_NAME, WORKTREE_PATH)).toStrictEqual({
      verdict: 'foreign',
      sessionPath: null,
      unreadable: true,
    });
  });

  it('a screen cut off where it looks like a shell prompt does not end the session', async () => {
    expect(await startOver(brokenOff('some output\nme@host wt % '))).toStrictEqual({
      outcome: 'threw',
      kills: 0,
      creates: 0,
    });
  });
});

describe('a screen that was read and shows no claude is still replaced (Issue #5027)', () => {
  it('[対照] a blank screen as tmux prints it: one newline per row of a 1000-row pane', async () => {
    expect(await startOver(answered('\n'.repeat(1000)))).toStrictEqual({
      outcome: 'threw',
      kills: 1,
      creates: 1,
    });
  });

  it('[対照] a screen that is back at the shell prompt', async () => {
    expect(await startOver(answered('some output\nme@host wt % '))).toStrictEqual({
      outcome: 'threw',
      kills: 1,
      creates: 1,
    });
  });
});

describe('the two timeouts, as Node itself reports them (Issue #5027)', () => {
  /** Every child ends by itself after this long, whatever becomes of the test. */
  const LIFE_MS = 15_000;
  const TEST_LIMIT_MS = 20_000;

  /** Run `script` in a real Node child that `execFile` ends after `timeout`. */
  async function endedByTimeout(script: string, timeout: number) {
    const real = await vi.importActual<typeof import('child_process')>('child_process');
    const promise = promisify(real.execFile)(process.execPath, ['-e', script], {
      timeout,
      env: { NODE_ENV: 'test' },
    });
    const { child } = promise;
    try {
      return await promise.then(
        ({ stdout }) => ({ settled: 'resolved', stdout, killed: child.killed }),
        (error: { code?: unknown; signal?: unknown; killed?: unknown }) => ({
          settled: 'rejected',
          code: error.code,
          signal: error.signal,
          killed: error.killed,
        })
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }

  it(
    '[対照] a child that takes SIGTERM and exits 0 resolves with nothing, and only `killed` tells',
    async () => {
      const script = `process.on('SIGTERM', () => process.exit(0)); setTimeout(() => process.exit(3), ${LIFE_MS});`;
      expect(await endedByTimeout(script, 3000)).toStrictEqual({
        settled: 'resolved',
        stdout: '',
        killed: true,
      });
    },
    TEST_LIMIT_MS
  );

  it(
    '[対照] a child that does not take SIGTERM rejects with the signal',
    async () => {
      const script = `setTimeout(() => process.exit(3), ${LIFE_MS});`;
      expect(await endedByTimeout(script, 500)).toStrictEqual({
        settled: 'rejected',
        code: null,
        signal: 'SIGTERM',
        killed: true,
      });
    },
    TEST_LIMIT_MS
  );
});
