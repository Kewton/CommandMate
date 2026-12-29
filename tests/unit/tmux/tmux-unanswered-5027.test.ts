/**
 * Six readers of tmux × ten answers tmux can give (Issue #5027).
 *
 * A tmux that does not answer in time does not always look like a failure:
 * Node ends the child with SIGTERM, a tmux client that takes the signal exits
 * with 0, and the call RESOLVES with no output. The only trace is
 * `child.killed`. So the fault here is made in that shape as well as in the
 * shape of an exception; a suite with only the exception stays green on a
 * product that never looks at `killed`.
 *
 * Only `child_process` is a stand-in. `tmux.ts` and everything above it is the
 * product. The stand-in fills in whatever `#{…}` format it is asked for instead
 * of answering a fixed line, so it does not care which question the product
 * chooses to ask.
 *
 * The axes and the expectations are in `tmux-unanswered-5027.oracle.ts`.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, vi } from 'vitest';

interface TmuxCall {
  subcommand: string;
  argv: string[];
}

/** How the child process ended, in the terms `execFile` reports it. */
type Ending =
  | { how: 'exit0'; stdout: string; killed: boolean }
  | { how: 'failed'; code: string | number | null; signal: string | null; killed: boolean; stderr: string };

type ExecPromise = Promise<{ stdout: string; stderr: string }> & { child: { killed: boolean } };

const rig = vi.hoisted(() => {
  const optionsWithValue = ['-L', '-S', '-f', '-c', '-T'];

  function parse(argv: string[]): TmuxCall {
    let index = 0;
    while (index < argv.length && argv[index].startsWith('-') && argv[index] !== '-V') {
      index += optionsWithValue.includes(argv[index]) ? 2 : 1;
    }
    return { subcommand: argv[index] ?? '', argv };
  }

  function toPromise(ending: Ending): ExecPromise {
    if (ending.how === 'exit0') {
      return Object.assign(Promise.resolve({ stdout: ending.stdout, stderr: '' }), {
        child: { killed: ending.killed },
      });
    }
    const error = Object.assign(new Error(`Command failed\n${ending.stderr}`), {
      code: ending.code,
      signal: ending.signal,
      killed: ending.killed,
      stdout: '',
      stderr: ending.stderr,
    });
    const rejected: Promise<{ stdout: string; stderr: string }> = Promise.reject(error);
    return Object.assign(rejected, { child: { killed: ending.killed } });
  }

  return {
    parse,
    toPromise,
    /** Every tmux command asked for, in order. */
    calls: [] as TmuxCall[],
    /** Commands the stand-in does not know. They are failed, never run. */
    unknown: [] as string[],
    /** Set per row. `null` = the stand-in does not know this command. */
    respond: (_call: TmuxCall): Ending | null => null,
  };
});

vi.mock('child_process', async (importOriginal) => {
  const { promisify } = await import('util');
  // Every other way to start a process is refused by the shared stand-in.
  const { fakeChildProcess } = await import('@tests/unit/guards/fake-tmux-child-process');
  const base = await fakeChildProcess(importOriginal);

  const notStarted = (command: string): ExecPromise => {
    rig.unknown.push(command);
    return rig.toPromise({
      how: 'failed',
      code: 'ENOENT',
      signal: null,
      killed: false,
      stderr: `spawn ${command} ENOENT`,
    });
  };
  const run = (file: string, argv: string[]): ExecPromise => {
    if (file !== 'tmux' && !file.endsWith('/tmux')) return notStarted([file, ...argv].join(' '));
    const call = rig.parse(argv);
    rig.calls.push(call);
    const ending = rig.respond(call);
    if (ending !== null) return rig.toPromise(ending);
    rig.unknown.push(argv.join(' '));
    return rig.toPromise({
      how: 'failed',
      code: 1,
      signal: null,
      killed: false,
      stderr: `unknown command: ${call.subcommand}`,
    });
  };

  const baseExecFile = base.execFile as (...args: unknown[]) => unknown;
  const baseExec = base.exec as (...args: unknown[]) => unknown;
  const execFile = Object.assign((...args: unknown[]) => baseExecFile(...args), {
    [promisify.custom]: (file: unknown, argv: unknown) =>
      run(String(file), Array.isArray(argv) ? argv.map(String) : []),
  });
  const exec = Object.assign((...args: unknown[]) => baseExec(...args), {
    [promisify.custom]: (command: unknown) => {
      if (String(command).trim() === 'which claude') {
        return rig.toPromise({ how: 'exit0', stdout: '/usr/local/bin/claude\n', killed: false });
      }
      const [file = '', ...argv] = String(command).trim().split(/\s+/);
      return run(file, argv);
    },
  });
  return { ...base, execFile, exec, default: { ...base, execFile, exec } };
});

import { resolveLivenessSpec } from '@/lib/cli-tools/liveness-spec';
import { probeSessionLiveness } from '@/lib/cli-tools/session-liveness';
import {
  resolveLegacySessionName,
  resolveNamespacedSessionName,
  resolveSessionName,
  setActiveSessionNamespace,
} from '@/lib/cli-tools/session-name';
import { clearCachedClaudePath, startClaudeSession } from '@/lib/session/claude-session';
import {
  clearLegacyAliasesForTests,
  lookupLegacyAlias,
  registerLegacyAlias,
} from '@/lib/tmux/legacy-session-alias';
import { checkSessionOwnership, resetForeignSessionWarningsForTesting } from '@/lib/tmux/session-ownership';
import { hasSession, listSessions, probeSession } from '@/lib/tmux/tmux';
import { registerIsolatedAgentHooksDir } from '@tests/helpers/agent-hooks-dir';
import { defineTableTest } from '@tests/helpers/table-test';
import { AXES, expectedFor, type Answer, type Entry, type Observed } from './tmux-unanswered-5027.oracle';

registerIsolatedAgentHooksDir('tmux-unanswered-5027');

const NAMESPACE = '0a1b2c3d';
const WORKTREE_ID = 'wt-5027';
const WORKTREE_PATH = '/nonexistent-5027/this-server/wt-5027';
const NEW_NAME = resolveNamespacedSessionName(NAMESPACE, 'claude', WORKTREE_ID);
const LEGACY_NAME = resolveLegacySessionName('claude', WORKTREE_ID);
const SOCKET = '/tmp/nonexistent-5027/default';

// -----------------------------------------------------------------------------
// The answers, in the shape the process boundary gives them
// -----------------------------------------------------------------------------

function exit0(stdout: string): Ending {
  return { how: 'exit0', stdout, killed: false };
}

function exit1(stderr: string): Ending {
  return { how: 'failed', code: 1, signal: null, killed: false, stderr };
}

/** The claude session every row is about, as the values of tmux's formats. */
const SESSION: Record<string, string> = {
  session_name: LEGACY_NAME,
  session_id: '$1',
  session_path: WORKTREE_PATH,
  session_windows: '1',
  session_attached: '0',
  pid: '4242',
  window_width: '200',
  window_height: '1000',
};

function fill(format: string, values: Record<string, string>): string {
  return format.replace(/#\{([a-z_]+)\}/g, (_match, key: string) => values[key] ?? '');
}

/** The format a `display-message` / `list-sessions` was given. */
function formatOf(call: TmuxCall): string {
  if (call.subcommand === 'list-sessions') return call.argv[call.argv.indexOf('-F') + 1] ?? '';
  return call.argv[call.argv.length - 1] ?? '';
}

/** tmux with the session there and claude waiting at its prompt. */
function whenPresent(call: TmuxCall): Ending | null {
  switch (call.subcommand) {
    case 'has-session':
      return exit0('');
    case 'list-sessions':
    case 'display-message':
      return exit0(`${fill(formatOf(call), SESSION)}\n`);
    case 'capture-pane':
      return exit0('❯ ');
    case 'show-window-options':
      return exit0('manual\n');
    default:
      return null;
  }
}

function whenMissing(call: TmuxCall): Ending {
  if (call.subcommand === 'list-sessions') return exit1('no sessions');
  if (call.subcommand === 'display-message') {
    // Measured: an unknown target is not a failure here, only empty columns.
    return exit0(`${fill(formatOf(call), { pid: SESSION.pid })}\n`);
  }
  return exit1(`can't find session: ${LEGACY_NAME}`);
}

function endingFor(answer: Answer, call: TmuxCall): Ending | null {
  switch (answer) {
    case 'present':
      return whenPresent(call);
    case 'missing':
      return whenMissing(call);
    case 'empty':
      return exit0('');
    case 'no-server':
      return exit1(`no server running on ${SOCKET}`);
    case 'no-socket':
      return exit1(`error connecting to ${SOCKET} (No such file or directory)`);
    case 'refused':
      return exit1(`error connecting to ${SOCKET} (Permission denied)`);
    case 'timeout-exit0':
      return { how: 'exit0', stdout: '', killed: true };
    case 'timeout-signal':
      return { how: 'failed', code: null, signal: 'SIGTERM', killed: true, stderr: '' };
    case 'not-installed':
      return { how: 'failed', code: 'ENOENT', signal: null, killed: false, stderr: '' };
    case 'other':
      return exit1('server exited unexpectedly');
  }
}

/**
 * A start is asked about the screen only: the session is there and is this
 * worktree's, and `capture-pane` alone gives the row's answer. A create always
 * fails, so no row goes on to wait for claude to come up.
 */
function endingForStart(answer: Answer, call: TmuxCall): Ending | null {
  if (call.subcommand === 'capture-pane') return endingFor(answer, call);
  if (call.subcommand === 'kill-session') return exit0('');
  if (call.subcommand === 'new-session') return exit1('create session failed');
  return whenPresent(call);
}

// -----------------------------------------------------------------------------
// The entries
// -----------------------------------------------------------------------------

/** `unreadable` is read as a property that may not exist, so its absence is a value. */
function withMark(answer: string, result: object): string {
  return 'unreadable' in result && result.unreadable === true ? `${answer}+unreadable` : answer;
}

async function ask(entry: Entry): Promise<string> {
  switch (entry) {
    case 'list':
      try {
        const { length } = await listSessions();
        if (length === 0) return 'none';
        return length === 1 ? '1 session' : `${length} sessions`;
      } catch {
        return 'threw';
      }
    case 'has':
      return String(await hasSession(LEGACY_NAME));
    case 'probe':
      return probeSession(LEGACY_NAME);
    case 'owner': {
      const ownership = await checkSessionOwnership(LEGACY_NAME, WORKTREE_PATH);
      return withMark(ownership.verdict, ownership);
    }
    case 'alive': {
      const verdict = await probeSessionLiveness(LEGACY_NAME, resolveLivenessSpec('claude'));
      return withMark(verdict.alive ? 'alive' : `exited: ${verdict.reason}`, verdict);
    }
    case 'start':
      try {
        await startClaudeSession({ worktreeId: WORKTREE_ID, worktreePath: WORKTREE_PATH });
        return 'returned';
      } catch {
        return 'threw';
      }
  }
}

function count(...subcommands: string[]): number {
  return rig.calls.filter((call) => subcommands.includes(call.subcommand)).length;
}

beforeEach(() => {
  rig.calls.length = 0;
  rig.unknown.length = 0;
  rig.respond = () => null;
  vi.stubEnv('CLAUDE_PATH', '');
  clearCachedClaudePath();
  resetForeignSessionWarningsForTesting();
  clearLegacyAliasesForTests();
  setActiveSessionNamespace(NAMESPACE);
  registerLegacyAlias(NEW_NAME, LEGACY_NAME);
});

afterEach(() => {
  setActiveSessionNamespace(null);
  clearLegacyAliasesForTests();
  clearCachedClaudePath();
  vi.unstubAllEnvs();
});

defineTableTest<Observed>({
  name: 'what each reader makes of an answer tmux gave, or did not (Issue #5027)',
  axes: AXES,
  oracle: expectedFor,
  run: async (row) => {
    const entry = row.entry as Entry;
    const answer = row.answer as Answer;
    if (resolveSessionName('claude', WORKTREE_ID) !== LEGACY_NAME) {
      throw new Error('the row has to begin with the session reached by its legacy name');
    }
    rig.respond = (call) => (entry === 'start' ? endingForStart(answer, call) : endingFor(answer, call));

    const said = await ask(entry);
    return {
      answer: said,
      alias: lookupLegacyAlias(NEW_NAME) === LEGACY_NAME ? 'kept' : 'dropped',
      kills: count('kill-session'),
      creates: count('new-session'),
      keys: count('send-keys', 'paste-buffer', 'load-buffer'),
    };
  },
});
