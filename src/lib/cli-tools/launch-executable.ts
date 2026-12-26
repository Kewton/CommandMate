/**
 * Which executable an agent's launch line names (Issue #4939).
 *
 * A bare name is resolved twice: by the server, when it asks whether the tool is
 * installed, and again by the pane's login shell, whose rc files rebuild `PATH`.
 * The two can disagree. In a UAT run the server found the fake `codex` that was put
 * first on its `PATH`, and the pane started the real one.
 *
 * Under UAT isolation the answer is therefore the absolute path of the first match
 * on the server's own `PATH`, and everything that needs an executable takes it from
 * here: the install check, codex's `--help` probe, agy's `agent` and `--version`, the
 * launch line and the relaunch that re-types it. `PATH` is walked once per launch, by
 * the install check; what it found is carried to the start, where
 * {@link confirmedLaunchExecutable} refuses it if it is gone rather than look for the
 * next one. Outside isolation nothing changes: `which` checks and the bare name is
 * typed. {@link isResolvedOnServerPath} holds the one condition between the two, so
 * resolving every launch means removing it there.
 *
 * claude, opencode and OpenCode V2 already name an absolute path of their own, and
 * `gh copilot` is not an executable's name, so none of them comes through here.
 *
 * @module lib/cli-tools/launch-executable
 */

import { accessSync, constants, statSync } from 'fs';
import { isAbsolute, resolve } from 'path';
import { isUatIsolationEnabled, UatIsolationLaunchRefusedError } from '@/config/uat-isolation';
import { shellQuote } from '@/lib/hooks/hook-settings-generator';
import type { AgentLaunchContext, AgentLaunchPlan } from '@/lib/hooks/sources/types';
import { findExecutableOnPath } from './copilot-executable';
import type { CLIToolType } from './types';

/** The tools whose launch line would otherwise name a bare executable. */
const RESOLVED_TOOLS: ReadonlySet<CLIToolType> = new Set<CLIToolType>([
  'codex',
  'antigravity',
  'command-code',
  'gemini',
  'copilot',
]);

/** Whether this launch names a path the server found, and not a name for the pane's shell. */
function isResolvedOnServerPath(toolId: CLIToolType): boolean {
  return RESOLVED_TOOLS.has(toolId) && isUatIsolationEnabled();
}

/**
 * - `by-name`: the pane's shell resolves the name, as it always has.
 * - `on-server-path`: the absolute path of the first match, or null for none.
 */
export type LocatedExecutable =
  | { kind: 'by-name' }
  | { kind: 'on-server-path'; path: string | null };

/** Where `command` is, or that this launch leaves it to the pane's shell. */
export function locateLaunchExecutable(toolId: CLIToolType, command: string): LocatedExecutable {
  if (!isResolvedOnServerPath(toolId)) return { kind: 'by-name' };
  const found = findExecutableOnPath(command);
  // A relative PATH entry is relative to this process, and the pane runs elsewhere.
  return { kind: 'on-server-path', path: found === null ? null : resolve(found) };
}

/**
 * The executable to launch: `command` itself, or its absolute path.
 *
 * Never falls back to the bare name when the path is wanted and there is none: the
 * pane's shell could still find one, which is the wrong executable by definition.
 *
 * @param located - What {@link locateLaunchExecutable} answered, when it was asked already
 * @throws {UatIsolationLaunchRefusedError} No such executable on the server's `PATH`
 */
export function resolveLaunchExecutable(
  toolId: CLIToolType,
  command: string,
  located: LocatedExecutable = locateLaunchExecutable(toolId, command)
): string {
  if (located.kind === 'by-name') return command;
  if (located.path === null) {
    throw new UatIsolationLaunchRefusedError(
      toolId,
      `no executable named ${command} is on the server's PATH`,
      `Put the ${command} this UAT should run on the PATH the server is started with.`
    );
  }
  return located.path;
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The executable to start now, given the one the install check found: `command` itself,
 * or that same path. `PATH` is not walked again, because the next match on it is one
 * nobody checked, such as the real agent behind the fake that was just removed.
 *
 * @param checked - What the install check found; ignored where the pane's shell decides
 * @throws {UatIsolationLaunchRefusedError} It is not an executable file any more, or was never found
 */
export function confirmedLaunchExecutable(toolId: CLIToolType, command: string, checked: string | null): string {
  if (!isResolvedOnServerPath(toolId)) return command;
  // Nothing was found by the check: refused as such, not looked up again here.
  if (checked === null) return resolveLaunchExecutable(toolId, command, { kind: 'on-server-path', path: null });
  const file = resolve(checked);
  if (isExecutableFile(file)) return file;
  throw new UatIsolationLaunchRefusedError(
    toolId,
    `the ${command} it found at ${file} is no longer an executable file`,
    `Keep the ${command} this UAT should run in place while the server is up, then start the session again.`
  );
}

/**
 * `plan` with its command quoted when it is nothing but a resolved path.
 *
 * Most sources quote the executable themselves. copilot's never does (`gh copilot`
 * is two words), and gemini's and Command Code's return it as it came when hook
 * injection is off. That was safe for a bare name and is not for a path, which may
 * hold a space. Acts only where a path was resolved.
 */
export function quoteResolvedExecutable(context: AgentLaunchContext, plan: AgentLaunchPlan): AgentLaunchPlan {
  const { target, executablePath } = context;
  if (!isAbsolute(executablePath) || plan.command !== executablePath) return plan;
  if (!isResolvedOnServerPath(target.cliToolId)) return plan;
  return { ...plan, command: shellQuote(executablePath) };
}
