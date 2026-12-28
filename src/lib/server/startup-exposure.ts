/**
 * The last check of the server's startup before it opens a port (Issue #5021).
 *
 * A session that `commandmate remote` left open still leads to the port it was
 * opened for. The CLI closes such a session before it starts a server, but a
 * server can be started without the CLI (`npm start`, PM2, systemd), so the
 * server looks for itself. It only refuses: it closes nothing and asks no
 * Provider, because a start that nobody watches is no moment to change what
 * reaches this machine.
 *
 * Like the database step, it returns an exit code and the text to print and
 * never ends the process itself. Importing this module does nothing.
 *
 * @module lib/server/startup-exposure
 */

import { dirname } from 'path';

import { describeWayOut } from '@/cli/utils/remote-session';
import { inspectRemoteRecords, inspectRemoteState } from '@/cli/utils/remote-state';
import { isValidTokenHash } from '@/config/auth-config';
import { isAuthEnabled } from '@/lib/security/auth';
import {
  isMainPortProtected,
  judgeExposure,
  type ExposureVerdict,
  type UnreadableKind,
} from '@/lib/server/remote-exposure';

export type StartupExposureResult = { ok: true } | { ok: false; exitCode: number; message: string };

/** Starting again does not fix it, so a supervisor must not try. */
const EXIT_NEEDS_A_PERSON = 78;

const WITH_AUTH = 'start it with "commandmate start --auth"';
const GUIDE = 'See "remote" in the CLI operations guide.';

const UNREADABLE: Readonly<Record<UnreadableKind, string>> = {
  record: 'the remote session record cannot be read',
  marker: 'a marker of a remote session record cannot be read',
  'marker-list': 'the list of remote session records cannot be read',
};

/** What was found, and what the user can do about it. */
function describeVerdict(verdict: Exclude<ExposureVerdict, { kind: 'safe' }>): {
  reason: string;
  nextSteps: string[];
} {
  const { path } = verdict;

  if (verdict.kind === 'unknown') {
    const check =
      verdict.what === 'marker-list'
        ? 'Check the permissions of that directory'
        : 'Check that no session is open, then delete that file';
    return {
      reason: `${UNREADABLE[verdict.what]} (${path}).`,
      nextSteps: [`${check}, or ${WITH_AUTH}. ${GUIDE}`],
    };
  }

  const nextSteps = [
    `Run "commandmate remote stop" from the installation that opened it (${dirname(path)}), or ${WITH_AUTH}.`,
  ];
  if (verdict.place === 'own') {
    // The way out names the file to delete, which is right for this installation's record only.
    const found = inspectRemoteState(path);
    if (found.kind === 'record') nextSteps.push(describeWayOut(found.state.handle));
  }
  return {
    reason: `port ${verdict.port} may still be published by ${verdict.provider} (recorded in ${path}).`,
    nextSteps,
  };
}

/**
 * Decide whether the main port may be opened.
 *
 * @param target - The port about to be opened
 * @returns `ok`, or the exit code and the text to print
 * @throws When the check itself fails; the caller must not open the port then either
 */
export async function checkStartupExposure(target: { port: number }): Promise<StartupExposureResult> {
  const auth = {
    // Both: pages and the API read the hash on each request, but the WebSocket
    // server keeps the one from when its module was loaded. A hash that Next took
    // from `.env` after that leaves the WebSocket open.
    tokenValid: isValidTokenHash(process.env.CM_AUTH_TOKEN_HASH) && isAuthEnabled(),
    // Read now: `.env` can have added it since the server looked at it first.
    scope: process.env.CM_AUTH_SCOPE,
  };
  if (isMainPortProtected(auth)) return { ok: true };

  const verdict = judgeExposure({ mainPort: target.port, ...auth, records: inspectRemoteRecords() });
  if (verdict.kind === 'safe') return { ok: true };

  // With a usable token and still unprotected, the port made for the phone does
  // ask for it, so "without authentication" would not be true of the whole server.
  const head = auth.tokenValid
    ? `Refusing to start: port ${target.port} would accept requests without authentication, and `
    : 'Refusing to start without authentication: ';
  const { reason, nextSteps } = describeVerdict(verdict);
  return {
    ok: false,
    exitCode: EXIT_NEEDS_A_PERSON,
    message: [`${head}${reason}`, ...nextSteps, `Exit code: ${EXIT_NEEDS_A_PERSON}`].join('\n'),
  };
}
