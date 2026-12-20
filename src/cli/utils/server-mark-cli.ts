/**
 * The entry scripts/uat/run-server.sh marks the judge's UAT server through
 * (Issue #4814 PR-C, H2): one writer for both launchers. The record is made,
 * written and removed by daemon.ts's functions — the ones `commandmate start
 * --daemon` uses — so run-server.sh never spells a record of its own.
 *
 *   node dist/cli/utils/server-mark-cli.js prepare
 *     Make (or check) the private record directory under CM_SERVER_MARK_BASE
 *     (default /tmp) and print the path of a new record, one line. Nothing is
 *     written there. 1 and no output when the directory is not one to use.
 *
 *   … write --path <record> --pid <server pid> --lstart <start time> --cwd <caller's cwd> --repo-root <checkout> --run-id <run id>
 *     Write the record of the server <pid> leads (pgid = pid): launcher
 *     `run-server`, repoRoot and runId as given, launcherCwd / worktreeRoot from
 *     <cwd>, the session of the tmux pane this process runs in, and the leader's
 *     start time read now — only when it is <start time> (the one run-server.sh
 *     fixed at the fork). 1 when it was not written (the start time cannot be read
 *     or is another, the record directory cannot be used, the file is there, …).
 *
 *   … remove --path <record> --pgid <pid> --lstart <start time> --run-id <run id>
 *     Remove <record> only when it is a complete v1 `run-server` record of that
 *     pgid, leader start time and run (the values run-server.sh fixed in memory).
 *     1 when it is kept (another run's, broken, gone, not a regular file, the
 *     record directory cannot be used).
 *
 * The same line for every verb (r2): exit 2 for arguments not of their shape (an
 * unknown verb or option, a missing or repeated one, a relative path, a path that
 * is not `<base>/commandmate-server-marks-<uid>/<32 hex>.json` by its text, a pid,
 * start time or run id not of its shape); exit 1 for what cannot be used when it
 * runs (the record directory, the record, the leader). Nothing here throws to the
 * caller: whatever does not work is a server started unmarked (M6), which
 * run-server.sh tells apart only by the exit.
 *
 * @module cli/utils/server-mark-cli
 */

import { realpathSync } from 'fs';
import { basename } from 'path';
import {
  DEFAULT_SERVER_MARK_DEPS,
  isServerMarkRecordPathShape,
  preparedServerMarkAt,
  prepareServerMarkPath,
  removeServerMarkRecord,
  writeServerMarkRecord,
  type ServerMarkLauncherDeps,
} from './daemon';
import { SERVER_MARK_RUN_ID_PATTERN } from '../types/server-mark';

export const SERVER_MARK_CLI_EXIT = { done: 0, notDone: 1, usage: 2 } as const;

export interface ServerMarkCliIo {
  out(text: string): void;
  err(text: string): void;
}

const PROCESS_IO: ServerMarkCliIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

/** `--name value` pairs, each named exactly once; null when anything else is there. */
function parseOptions(args: readonly string[], names: readonly string[]): Record<string, string> | null {
  const out: Record<string, string> = {};
  if (args.length !== names.length * 2) return null;
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (!name.startsWith('--') || !names.includes(name.slice(2)) || name.slice(2) in out) return null;
    out[name.slice(2)] = value;
  }
  return out;
}

const isAbsolute = (value: string): boolean => value.startsWith('/') && !/[\0\n\r]/.test(value);
const asPid = (value: string): number | null => (/^[0-9]{1,10}$/.test(value) && Number(value) > 1 ? Number(value) : null);

/**
 * Run one verb (see the module comment). `overrides` replace what is read from the
 * machine (tests); the exit is returned, never thrown.
 */
export function runServerMarkCli(
  argv: readonly string[],
  io: ServerMarkCliIo = PROCESS_IO,
  overrides: Partial<ServerMarkLauncherDeps> = {}
): number {
  const deps: ServerMarkLauncherDeps = { ...DEFAULT_SERVER_MARK_DEPS, ...overrides };
  const [verb, ...rest] = argv;
  const usage = (why: string): number => {
    io.err(`server-mark-cli: ${why}\n`);
    return SERVER_MARK_CLI_EXIT.usage;
  };
  try {
    switch (verb) {
      case 'prepare': {
        if (rest.length !== 0) return usage('prepare takes no arguments');
        const path = prepareServerMarkPath(deps);
        if (path === null) return SERVER_MARK_CLI_EXIT.notDone;
        io.out(`${path}\n`);
        return SERVER_MARK_CLI_EXIT.done;
      }
      case 'write': {
        const o = parseOptions(rest, ['path', 'pid', 'lstart', 'cwd', 'repo-root', 'run-id']);
        if (!o) return usage('write --path <record> --pid <pid> --lstart <start time> --cwd <dir> --repo-root <dir> --run-id <id>');
        const pid = asPid(o.pid);
        if (
          pid === null ||
          o.lstart.trim() === '' ||
          !isAbsolute(o.cwd) ||
          !isAbsolute(o['repo-root']) ||
          !SERVER_MARK_RUN_ID_PATTERN.test(o['run-id'])
        ) {
          return usage('write: --pid must be a pid, --lstart not empty, --cwd and --repo-root absolute, --run-id [A-Za-z0-9-]');
        }
        if (!isServerMarkRecordPathShape(o.path, deps)) return usage(`write: ${o.path} is not a record path`);
        const cwdDeps: ServerMarkLauncherDeps = { ...deps, cwd: () => o.cwd };
        // The shape is right: a null here is a record directory that cannot be used now.
        const mark = preparedServerMarkAt(o.path, cwdDeps);
        if (mark === null) return SERVER_MARK_CLI_EXIT.notDone;
        const repoRoot = realpathOrSelf(o['repo-root']);
        const origin = { launcher: 'run-server' as const, repoRoot, runId: o['run-id'], expectedLeaderStartTime: o.lstart };
        return writeServerMarkRecord(mark, pid, cwdDeps, origin)
          ? SERVER_MARK_CLI_EXIT.done
          : SERVER_MARK_CLI_EXIT.notDone;
      }
      case 'remove': {
        const o = parseOptions(rest, ['path', 'pgid', 'lstart', 'run-id']);
        if (!o) return usage('remove --path <record> --pgid <pid> --lstart <start time> --run-id <id>');
        const pgid = asPid(o.pgid);
        if (pgid === null || !SERVER_MARK_RUN_ID_PATTERN.test(o['run-id']) || o.lstart.trim() === '') {
          return usage('remove: --pgid must be a pid, --lstart not empty, --run-id [A-Za-z0-9-]');
        }
        if (!isServerMarkRecordPathShape(o.path, deps)) return usage(`remove: ${o.path} is not a record path`);
        return removeServerMarkRecord(o.path, { launcher: 'run-server', pgid, leaderStartTime: o.lstart, runId: o['run-id'] }, deps)
          ? SERVER_MARK_CLI_EXIT.done
          : SERVER_MARK_CLI_EXIT.notDone;
      }
      default:
        return usage(`unknown verb ${verb === undefined ? '(none)' : JSON.stringify(verb)}: prepare | write | remove`);
    }
  } catch {
    return SERVER_MARK_CLI_EXIT.notDone;
  }
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** Run as `node …/server-mark-cli.js <verb> …` (run-server.sh), not when imported. */
if (basename(process.argv[1] ?? '') === 'server-mark-cli.js') {
  process.exitCode = runServerMarkCli(process.argv.slice(2));
}
