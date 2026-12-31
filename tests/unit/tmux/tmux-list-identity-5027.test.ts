/**
 * What the list of sessions says about each session (Issue #5027).
 *
 * The list has to tell a session from the one that had its name before: by its
 * ID and by the pid of the server it is on. It also has to be readable where a
 * tmux client outside UTF-8 prints every tab as `_`, and it has to go on reading
 * the four tab-separated columns it had before.
 *
 * Only `child_process` is a stand-in. It fills in whatever `#{…}` format it is
 * asked for, and only then turns the tabs into `_`, as tmux does.
 *
 * Rows marked `[先に赤]` failed before the product was changed; `[対照]` rows
 * held before it and have to go on holding.
 *
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ExecPromise = Promise<{ stdout: string; stderr: string }> & { child: { killed: boolean } };

const rig = vi.hoisted(() => {
  function resolved(stdout: string): ExecPromise {
    return Object.assign(Promise.resolve({ stdout, stderr: '' }), { child: { killed: false } });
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
    /** Commands the stand-in does not know. They are failed, never run. */
    unknown: [] as string[],
    /** False = the client's locale is not UTF-8: tmux prints `_` for every tab. */
    utf8: true,
    /** Set per test: the output for the format the list was asked in. */
    list: (_format: string): string => '',
  };
});

vi.mock('child_process', async (importOriginal) => {
  const { promisify } = await import('util');
  // Every other way to start a process is refused by the shared stand-in.
  const { fakeChildProcess } = await import('@tests/unit/guards/fake-tmux-child-process');
  const base = await fakeChildProcess(importOriginal);

  const baseExecFile = base.execFile as (...args: unknown[]) => unknown;
  const execFile = Object.assign((...args: unknown[]) => baseExecFile(...args), {
    [promisify.custom]: (file: unknown, args: unknown): ExecPromise => {
      const argv = Array.isArray(args) ? args.map(String) : [];
      if (file !== 'tmux' || argv[0] !== 'list-sessions') {
        rig.unknown.push([String(file), ...argv].join(' '));
        return rig.rejected('ENOENT', `spawn ${String(file)} ENOENT`);
      }
      const stdout = rig.list(argv[argv.indexOf('-F') + 1] ?? '');
      return rig.resolved(rig.utf8 ? stdout : stdout.replace(/\t/g, '_'));
    },
  });
  return { ...base, execFile, default: { ...base, execFile } };
});

import { listSessions } from '@/lib/tmux/tmux';

interface Session {
  name: string;
  id: string;
  path: string;
}

const PID = '4242';
const FIRST: Session = { name: 'mcbd-claude-wt-5027', id: '$7', path: '/nonexistent-5027/first' };

/** tmux answering in the format it was asked in. */
function asAsked(...sessions: Session[]): (format: string) => string {
  return (format) =>
    sessions
      .map(({ name, id, path }) => {
        const columns: Record<string, string> = {
          session_name: name,
          session_id: id,
          session_path: path,
          session_windows: '3',
          session_attached: '1',
          pid: PID,
        };
        return `${format.replace(/#\{([a-z_]+)\}/g, (_match, key: string) => columns[key] ?? '')}\n`;
      })
      .join('');
}

/** The four columns the list had before, whatever it is asked for. */
function fourColumns({ name, path }: Session): () => string {
  return () => `${[name, '3', '1', path].join('\t')}\n`;
}

/** What was read, as text: which type the ID and the pid have is not the matter here. */
function read(session: object): Record<string, string> {
  const values: Record<string, unknown> = { ...session };
  return Object.fromEntries(
    ['name', 'windows', 'attached', 'path', 'sessionId', 'serverPid'].map((key) => [key, String(values[key])])
  );
}

function expected({ name, id, path }: Session): Record<string, string> {
  return { name, windows: '3', attached: 'true', path, sessionId: id, serverPid: PID };
}

beforeEach(() => {
  rig.utf8 = true;
  rig.unknown.length = 0;
});

afterEach(() => {
  if (rig.unknown.length > 0) throw new Error(`前提: something else was started: ${rig.unknown.join(', ')}`);
});

describe('the list tells which session has a name (Issue #5027)', () => {
  it('[先に赤] the session ID and the pid of the server are read', async () => {
    const second: Session = { name: 'mcbd-codex-wt-5027', id: '$12', path: '/nonexistent-5027/the second' };
    rig.list = asAsked(FIRST, second);
    expect((await listSessions()).map(read)).toStrictEqual([expected(FIRST), expected(second)]);
  });

  it('[先に赤] they are read next to a path with a ":" and a tab in it', async () => {
    const odd: Session = { ...FIRST, path: '/nonexistent-5027/a:b:c\td' };
    rig.list = asAsked(odd);
    expect((await listSessions()).map(read)).toStrictEqual([expected(odd)]);
  });

  it('[先に赤] the name, the path and the ID are right where a tab comes back as "_"', async () => {
    rig.utf8 = false;
    rig.list = asAsked(FIRST);
    expect((await listSessions()).map(read)).toStrictEqual([expected(FIRST)]);
  });
});

describe('the four columns the list had before (Issue #5027)', () => {
  it('[対照] they are read as they were, and nothing is added', async () => {
    rig.list = fourColumns(FIRST);
    expect(await listSessions()).toStrictEqual([{ name: FIRST.name, windows: 3, attached: true, path: FIRST.path }]);
  });

  it('[対照] a ":" in the path changes nothing', async () => {
    const path = '/nonexistent-5027/a:1:2:3:b';
    rig.list = fourColumns({ ...FIRST, path });
    expect(await listSessions()).toStrictEqual([{ name: FIRST.name, windows: 3, attached: true, path }]);
  });
});
