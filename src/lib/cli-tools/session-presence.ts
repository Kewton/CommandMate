/**
 * Whether an instance's tmux session is there, for a caller that is about to
 * delete what the session uses (Issue #5062).
 *
 * `isRunning` cannot say it: it folds "tmux gave no answer" into "not running",
 * and OpenCode V2's starts a resume as a side effect. And today's name is not
 * the whole question. When `list-sessions` failed at startup, a session started
 * before the namespace existed (Issue #2866) was not adopted, so it is alive
 * under its legacy name only.
 *
 * In this directory because `src/lib/hooks/**` may not import `src/lib/tmux/**`
 * (`.eslintrc.json`, Issue #1922).
 *
 * @module lib/cli-tools/session-presence
 */

import { probeSession, type SessionPresence } from '../tmux/tmux';
import { resolveLegacySessionName, resolveSessionName } from './session-name';
import type { CLIToolType } from './types';

export type { SessionPresence };

/**
 * Ask tmux for the instance's session, by today's name and then by its legacy one.
 *
 * A session found under the legacy name only is `unknown`, not `present`: that
 * name carries no namespace, so it may be another CommandMate's.
 *
 * @throws Error if a session name cannot be built for the instance
 */
export async function probeInstanceSession(
  cliToolId: CLIToolType,
  worktreeId: string,
  instanceId?: string
): Promise<SessionPresence> {
  // Both before asking: `probeSession` drops the legacy alias of a session it
  // finds absent, after which `resolveSessionName` answers another name.
  const name = resolveSessionName(cliToolId, worktreeId, instanceId);
  const legacyName = resolveLegacySessionName(cliToolId, worktreeId, instanceId);

  const presence = await probeSession(name);
  if (presence !== 'absent' || legacyName === name) return presence;
  return (await probeSession(legacyName)) === 'absent' ? 'absent' : 'unknown';
}
