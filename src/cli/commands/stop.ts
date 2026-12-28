/**
 * Stop Command
 * Issue #96: npm install CLI support
 * Issue #125: Use getPidFilePath for correct path resolution
 * Issue #136: Add --issue flag for worktree-specific server stop
 * Issue #5021: Close the session `commandmate remote` left open as well
 * Stop CommandMate server
 */

import { StopOptions, ExitCode, getErrorMessage } from '../types';
import { CLILogger } from '../utils/logger';
import { DaemonManager } from '../utils/daemon';
import { logSecurityEvent } from '../utils/security-logger';
import { getPidFilePath } from '../utils/env-setup';
import { validateIssueNoResult } from '../utils/input-validators';
import { isPortInUse } from '../utils/server-ready';
import { resolveServerEndpoint } from '../utils/server-url';
import { describeListeners } from '../utils/process-inspect';
import {
  closeRemoteSession,
  describeUnrecordedSession,
  describeWayOut,
  loadRemoteProviders,
  reportStopOutcome,
  type CloseResult,
} from '../utils/remote-session';
import {
  RemoteTestPathError,
  inspectRemoteRecords,
  inspectRemoteState,
  isRemoteStateOnDisk,
  type RemoteState,
} from '../utils/remote-state';

const logger = new CLILogger();

/** What is at the place this installation records its own remote session in. */
type OwnRecord =
  | { kind: 'none' }
  | { kind: 'record'; path: string; state: RemoteState }
  | { kind: 'unreadable'; path: string };

/** The remote session as it was just before the server was stopped (Issue #5021). */
interface SessionAtStop {
  issue: number | undefined;
  /** Port the server is recorded with; undefined when that is not known. */
  serverPort: number | undefined;
  found: OwnRecord;
  /** Null when no closing was tried. */
  closing: { state: RemoteState; result: CloseResult } | null;
  /** What went wrong, kept until the server was stopped. */
  held: { error: unknown } | null;
}

/**
 * Sessions of other installations are left out: they are not this command's to
 * close, and the next start without authentication looks at them anyway.
 */
function readOwnRecord(): OwnRecord {
  const own = inspectRemoteRecords().find(({ place }) => place === 'own');
  if (own === undefined) return { kind: 'none' };
  const { path } = own;
  if (own.kind === 'unreadable') return { kind: 'unreadable', path };

  const inspected = inspectRemoteState(path);
  if (inspected.kind === 'record') return { kind: 'record', path, state: inspected.state };
  return inspected.kind === 'none' ? { kind: 'none' } : { kind: 'unreadable', path };
}

/**
 * Whether the session was opened for the server being stopped.
 *
 * `remote` only ever starts the main server, so its session goes with that one
 * whatever port was recorded. A worktree server has to be on the published port,
 * and the main server must not be: the port recorded for a worktree server can be
 * wrong (it does not follow `MCBD_PORT`), and a session in use would be cut off.
 */
async function goesWithServer(state: RemoteState, { issue, serverPort }: SessionAtStop): Promise<boolean> {
  if (issue === undefined) return true;
  const published = state.server.remoteIngressPort ?? state.server.port;
  if (published !== serverPort) return false;
  const main = await new DaemonManager(getPidFilePath()).getStatus();
  return !(main?.running && main.port === published);
}

/** Say what closing the session came to, as far as it is known before the server is stopped. */
function reportClosing(state: RemoteState, { ok, outcome, error }: CloseResult): void {
  reportStopOutcome(outcome);
  if (error !== undefined) {
    logger.error(`Failed to close the ${state.provider} session: ${error}`);
  }
  logSecurityEvent({
    timestamp: new Date().toISOString(),
    command: 'stop',
    action: ok ? 'success' : 'failure',
    details: `stop: earlier session provider=${state.provider} reverted=${ok}`,
  });
  if (ok && !isRemoteStateOnDisk(state)) {
    logger.success(`The earlier ${state.provider} session is no longer open.`);
  }
}

/**
 * After the server was stopped, say what is left of the remote session.
 *
 * Looks at the record once more. One that is there now may belong to a session
 * another terminal has just opened, so it is reported and never closed.
 *
 * @param session - The session before the stop
 * @param serverStopped - Whether there was a server and it was stopped
 * @returns false when a session may still be open
 * @throws What was held back until the server was stopped
 */
async function settleSession(session: SessionAtStop, serverStopped: boolean): Promise<boolean> {
  const { issue, found, closing, held } = session;
  if (held !== null) throw held.error;

  if (closing !== null && !closing.result.ok) {
    const { provider, handle } = closing.state;
    const unconfirmed =
      `${serverStopped ? 'The server was stopped, but the' : 'The'} ${provider} session ` +
      'could not be confirmed closed; it may still be reachable.';
    if (isRemoteStateOnDisk(closing.state)) {
      logger.error(unconfirmed);
      logger.info('Run "commandmate remote stop" before starting a server without authentication.');
      logger.info(describeWayOut(handle));
    } else {
      logger.error(`${unconfirmed} ${describeUnrecordedSession(handle)}`);
    }
    return false;
  }

  const left = found.kind === 'unreadable' ? found : readOwnRecord();
  if (left.kind === 'none') return true;

  if (left.kind === 'unreadable') {
    if (issue === undefined) {
      logger.error(
        `The remote session record cannot be read (${left.path}), ` +
          'so it could not be confirmed that no session is open.'
      );
      logger.info(
        'Check that no session is open, then delete that file. See "remote" in the CLI operations guide.'
      );
      return false;
    }
    // Nothing says that it is about this worktree server, so it is no failure of this stop.
    if (closing === null) {
      logger.warn(`The remote session record cannot be read (${left.path}), so no session was closed.`);
    }
    return true;
  }

  if (closing !== null && isRemoteStateOnDisk(closing.state)) {
    logger.error(
      `The ${closing.state.provider} session is no longer open, but its record could not be removed.`
    );
    logger.info(`Delete ${left.path}.`);
    return false;
  }
  if (!(await goesWithServer(left.state, session))) return true;

  logger.error(
    'Another "commandmate remote" recorded a session while the server was being stopped; it was not closed.'
  );
  logger.info('Check it with "commandmate remote status".');
  return false;
}

/**
 * Issue #3087: with nothing recorded to stop, make sure nothing answers on the configured port
 * either. A server whose PID file is gone (an orphan from an earlier start, or a file removed by
 * a failed run) still serves there, and "Status: Stopped" would be false. Such a process cannot
 * be proven to be ours, so it is reported, never killed.
 *
 * Only the main server's .env port is known here; a worktree server's port is not re-derived.
 *
 * @returns true when the configured port is free
 */
async function ensureConfiguredPortFree(daemonManager: DaemonManager, serverLabel: string): Promise<boolean> {
  const endpoint = resolveServerEndpoint(daemonManager.getEffectiveEnv());
  const host = endpoint.bind === '0.0.0.0' ? '127.0.0.1' : endpoint.bind;
  if (!(await isPortInUse(host, endpoint.port))) {
    return true;
  }
  const listeners = describeListeners(endpoint.port);
  logger.error(
    `${serverLabel} has no running process on record, but something is answering on ${host}:${endpoint.port}` +
      `${listeners ? `: ${listeners}` : ''}.`
  );
  logger.info(
    'It was not started through this PID file, so it was not stopped. ' +
      'If it is an earlier CommandMate server, stop it yourself (e.g. kill <PID>).'
  );
  logSecurityEvent({
    timestamp: new Date().toISOString(),
    command: 'stop',
    action: 'failure',
    details: `Unrecorded listener on port ${endpoint.port}${listeners ? ` (${listeners})` : ''}`,
  });
  return false;
}

/**
 * Execute stop command
 * Issue #125: Use getPidFilePath for correct path resolution
 * Issue #136: Support --issue flag for worktree-specific server stop
 * Issue #5021: The remote session is closed first. The other way round, whatever takes the
 * freed port next would be published. The server is stopped whatever becomes of the session.
 */
export async function stopCommand(options: StopOptions): Promise<void> {
  try {
    // Issue #136: Validate issue number if provided
    if (options.issue !== undefined) {
      const validation = validateIssueNoResult(options.issue);
      if (!validation.valid) {
        logger.error(`Invalid issue number: ${validation.error}`);
        process.exit(ExitCode.STOP_FAILED);
        return;
      }
    }

    // Issue #125: Get PID file path from correct location
    // Issue #136: Use issue number for worktree-specific PID file
    const pidFilePath = getPidFilePath(options.issue);
    const daemonManager = new DaemonManager(pidFilePath);

    // Issue #136: Show which server we're stopping
    const serverLabel = options.issue !== undefined
      ? `Issue #${options.issue} server`
      : 'Main server';

    // Check if running
    const running = await daemonManager.isRunning();
    const status = await daemonManager.getStatus();

    const session: SessionAtStop = {
      issue: options.issue,
      serverPort: status?.port,
      found: { kind: 'none' },
      closing: null,
      held: null,
    };
    try {
      session.found = readOwnRecord();
      if (session.found.kind === 'record' && (await goesWithServer(session.found.state, session))) {
        const { state } = session.found;
        const result = await closeRemoteSession(state, loadRemoteProviders);
        session.closing = { state, result };
        reportClosing(state, result);
      }
    } catch (error) {
      // Not dropped: settleSession() throws it once the server was stopped.
      session.held = { error };
    }

    if (!running) {
      let stopped = true;
      if (status === null) {
        logger.info(`${serverLabel} is not running (no PID file found)`);
      } else {
        logger.info(`${serverLabel} is not running (stale PID file)`);
        // Issue #3087: the recorded npm process can be gone while the server it launched still
        // listens as an orphan. stop() finds that process group and stops it, and only reports
        // failure when something is left behind.
        if (!(await daemonManager.stop(options.force))) {
          logger.error(`Failed to stop ${serverLabel}: its processes or port are still in use`);
          logSecurityEvent({
            timestamp: new Date().toISOString(),
            command: 'stop',
            action: 'failure',
            details: `Failed to stop orphaned server of PID ${status.pid ?? 'unknown'}${options.issue !== undefined ? ` (Issue #${options.issue})` : ''}`,
          });
          stopped = false;
        }
      }
      if (stopped && options.issue === undefined) {
        stopped = await ensureConfiguredPortFree(daemonManager, serverLabel);
      }
      if (stopped && status === null) {
        logger.info('Status: Stopped');
      }
      const settled = await settleSession(session, false);
      process.exit(stopped && settled ? ExitCode.SUCCESS : ExitCode.STOP_FAILED);
      return;
    }

    const pid = status?.pid;

    if (options.force) {
      logger.warn(`Force stopping ${serverLabel} (PID: ${pid})...`);

      logSecurityEvent({
        timestamp: new Date().toISOString(),
        command: 'stop',
        action: 'warning',
        details: `--force flag used (SIGKILL) on PID ${pid}${options.issue !== undefined ? ` (Issue #${options.issue})` : ''}`,
      });
    } else {
      logger.info(`Stopping ${serverLabel} (PID: ${pid})...`);
    }

    const result = await daemonManager.stop(options.force);

    if (result) {
      logger.success(`${serverLabel} stopped`);

      logSecurityEvent({
        timestamp: new Date().toISOString(),
        command: 'stop',
        action: 'success',
        details: `Server stopped (PID: ${pid})${options.issue !== undefined ? ` (Issue #${options.issue})` : ''}`,
      });
    } else {
      logger.error(`Failed to stop ${serverLabel}`);

      logSecurityEvent({
        timestamp: new Date().toISOString(),
        command: 'stop',
        action: 'failure',
        details: `Failed to stop PID ${pid}${options.issue !== undefined ? ` (Issue #${options.issue})` : ''}`,
      });
    }

    const settled = await settleSession(session, result);
    process.exit(result && settled ? ExitCode.SUCCESS : ExitCode.STOP_FAILED);
  } catch (error) {
    if (error instanceof RemoteTestPathError) throw error;

    const message = getErrorMessage(error);
    logger.error(`Stop failed: ${message}`);

    logSecurityEvent({
      timestamp: new Date().toISOString(),
      command: 'stop',
      action: 'failure',
      details: message,
    });

    process.exit(ExitCode.UNEXPECTED_ERROR);
  }
}
