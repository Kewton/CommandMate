/**
 * Closing a session that `commandmate remote` opened, and what to tell the user
 * when that cannot be confirmed (Issues #1937, #5020, #5021).
 *
 * Design: `docs/design/remote-qr-pairing-1937.md` §6.3, §7.4.
 *
 * Apart from the `remote` command because it is not the only one that has to
 * close a session: a server that asks for no token must not be started behind
 * one, which {@link clearExposure} sees to. The Providers are passed in, and
 * only their types are imported, so that a command that closes nothing does not
 * load them.
 *
 * @module remote-session
 */

import { dirname } from 'path';

import { getErrorMessage } from '../types';
import { isValidTokenHash } from '../../config/auth-config';
import type {
  RemoteHandle,
  RemoteProvider,
  RemoteProviderId,
  StopOutcome,
} from '../../lib/remote';
import { consumePairingHandoff } from '../../lib/security/pairing-code';
import {
  isMainPortProtected,
  judgeExposure,
  type ExposureVerdict,
  type UnreadableKind,
} from '../../lib/server/remote-exposure';
import { CLILogger } from './logger';
import {
  RemoteTestPathError,
  assertTestSessionPaths,
  getRemoteStatePath,
  inspectRemoteRecords,
  inspectRemoteState,
  isRemoteStateOnDisk,
  removeOwnRemoteState,
  type RemoteState,
} from './remote-state';
import { logSecurityEvent } from './security-logger';
import { isPortInUse } from './server-ready';

const logger = new CLILogger();

/** Lists the Providers, right away or once they are loaded. */
export type ListProviders = () => readonly RemoteProvider[] | Promise<readonly RemoteProvider[]>;

/**
 * Load the Providers now. For the commands that seldom close anything: a start
 * that has no session in its way must not pay for them.
 */
export const loadRemoteProviders: ListProviders = async () => {
  const { createRemoteProviders } = await import('../../lib/remote');
  return createRemoteProviders();
};

/** What closing one session came to. */
export interface CloseResult {
  ok: boolean;
  outcome?: StopOutcome;
  error?: string;
}

/**
 * What is left to do when `remote stop` keeps failing. Only for a record that is
 * still this session's: it tells the user to delete that file.
 *
 * @param handle - The session that could not be closed
 * @returns The line to show
 */
export function describeWayOut(handle: RemoteHandle): string {
  return (
    `If that keeps failing, check ${describeClue(handle)} yourself. ` +
    `Only after you know that the session is closed, delete ${getRemoteStatePath()}.`
  );
}

/**
 * What to do about a session whose record was replaced or removed meanwhile.
 *
 * @param handle - The session that could not be closed
 * @returns The sentences to show
 */
export function describeUnrecordedSession(handle: RemoteHandle): string {
  return (
    'It is no longer recorded, so "commandmate remote stop" cannot close it. ' +
    `Check ${describeClue(handle)} before starting a server without authentication.`
  );
}

/**
 * What a person needs to find a session that no record leads to.
 *
 * @param handle - The session
 * @returns The process or the configuration entries behind it
 */
export function describeClue(handle: RemoteHandle): string {
  const clues = Object.entries(handle.owned.revert ?? {}).map(
    ([key, upstream]) => `${key} -> ${upstream}`
  );
  if (handle.owned.pid !== null) clues.unshift(`process ${handle.owned.pid}`);
  return clues.length > 0 ? clues.join(', ') : `the ${handle.provider} session`;
}

/**
 * Say something where failing to say it must not stop the cleanup.
 *
 * @param tell - Shows a line or writes a log entry
 */
export function tellSafely(tell: () => void): void {
  try {
    tell();
  } catch {
    // Nobody is left to tell, for example after the terminal was closed. What
    // was opened still has to be closed (Issue #5020).
  }
}

/**
 * Close the outside door for a recorded session.
 *
 * Everything about this routine is shaped by §6.3: the Provider is handed the
 * recorded `RemoteHandle` and nothing else, so it can only undo what
 * CommandMate created; anything the handle also found already in place comes
 * back in `skipped` and is reported rather than removed. The state file is kept
 * when the revert did not complete, so a second `remote stop` can retry, and
 * when another command recorded its own session meanwhile (Issue #5020).
 *
 * @param state - The recorded session
 * @param listProviders - Where the Providers come from
 * @param jsonOnly - Whether stdout may hold nothing but one JSON answer
 * @returns Whether the Provider reverted cleanly, plus what it reported
 */
export async function closeRemoteSession(
  state: RemoteState,
  listProviders: ListProviders,
  jsonOnly = false
): Promise<CloseResult> {
  assertTestSessionPaths(state);

  // The plaintext token goes first, whatever happens to the Provider (§7.4).
  consumePairingHandoff(state.pairing.filePath);

  const closed = await stopThroughProvider(state.handle, listProviders, state.provider, jsonOnly);
  if (closed.ok) {
    removeOwnRemoteState(state);
  }
  return closed;
}

/** How long a close may take before the user is told that it is being waited for. */
export const CLOSE_NOTICE_DELAY_MS = 3_000;

/**
 * Hand one handle to the Provider that created it.
 *
 * @param handle - What to close
 * @param listProviders - Where the Providers come from. Failing to list them is
 *   a session that could not be closed, like any other failure here
 * @param providerId - Which Provider, when a record names it separately
 * @param jsonOnly - Whether stdout may hold nothing but one JSON answer, so that
 *   a long wait has to pass unmentioned
 * @returns Whether the Provider reverted cleanly, plus what it reported
 */
export async function stopThroughProvider(
  handle: RemoteHandle,
  listProviders: ListProviders,
  providerId: RemoteProviderId = handle.provider,
  jsonOnly = false
): Promise<CloseResult> {
  let notice: ReturnType<typeof setTimeout> | undefined;

  try {
    const listed = listProviders();
    // Awaited only when there is something to wait for: `remote` reacts to
    // Ctrl+C between its steps, and one more step would move that moment.
    const providers = listed instanceof Promise ? await listed : listed;
    const provider = providers.find((entry) => entry.id === providerId);
    if (provider === undefined) {
      return { ok: false, error: `Unknown provider in the state file: ${providerId}` };
    }

    if (!jsonOnly) {
      notice = setTimeout(() => {
        tellSafely(() =>
          logger.info(
            `Waiting for the ${providerId} session to close. This can take about half a minute.`
          )
        );
      }, CLOSE_NOTICE_DELAY_MS);
      // The notice alone is no reason to keep the command running.
      notice.unref();
    }

    const outcome = await provider.stop(handle);
    return { ok: outcome.reverted, outcome };
  } catch (error) {
    if (error instanceof RemoteTestPathError) throw error;
    return { ok: false, error: getErrorMessage(error) };
  } finally {
    clearTimeout(notice);
  }
}

/**
 * Report what the outcome of a Provider teardown was.
 *
 * @param outcome - What the Provider said it did
 */
export function reportStopOutcome(outcome: StopOutcome | undefined): void {
  for (const skipped of outcome?.skipped ?? []) {
    logger.info(`  Left alone (existed before this session): ${skipped}`);
  }
  for (const warning of outcome?.warnings ?? []) {
    logger.warn(`  ${warning}`);
  }
}

/** The commands that check before they start, or restart, a server. */
export type GatedCommand = 'start' | 'update';

/** Why a server may not be started, and what is left to do about it. */
interface Refusal {
  /** The rest of the sentence that begins with what is being refused. */
  reason: string;
  nextSteps: string[];
  /** For the security log: no path, address, URL or clue. */
  summary: string;
  /** Whether everything is as it was before the command. */
  nothingChanged: boolean;
}

/**
 * A server was not started, or not stopped for an update, because it would
 * answer outsiders without asking for a token (Issue #5021).
 *
 * `message` can hold what identifies a session, which belongs on the screen
 * only. {@link summary} is what may be logged.
 */
export class ExposureRefusedError extends Error {
  readonly nextSteps: readonly string[];
  readonly summary: string;
  /** False once closing a session was tried: even a failed try can undo a part of it. */
  readonly nothingChanged: boolean;

  constructor(head: string, refusal: Refusal) {
    super(head + refusal.reason);
    this.name = 'ExposureRefusedError';
    this.nextSteps = refusal.nextSteps;
    this.summary = refusal.summary;
    this.nothingChanged = refusal.nothingChanged;
  }
}

/** What {@link clearExposure} has to know. */
export interface ExposureCheck {
  command: GatedCommand;
  /** The environment the server will really be given, not one worked out again. */
  env: Readonly<Record<string, string | undefined>>;
  /** Called only when there is something to close. */
  listProviders: ListProviders;
  /**
   * The port of a running server that the caller stops next. Something listening
   * there is no reason to leave the session open. Asked only before closing.
   */
  portBeingStopped?: () => Promise<number | undefined>;
}

/** Both Providers forward to the IPv4 loopback address, whatever `CM_BIND` is. */
const PUBLISHED_HOST = '127.0.0.1';

const UNREADABLE: Readonly<Record<UnreadableKind, string>> = {
  record: 'the remote session record cannot be read',
  marker: 'a marker of a remote session record cannot be read',
  'marker-list': 'the list of remote session records cannot be read',
};

const GUIDE = 'See "remote" in the CLI operations guide.';

/**
 * Port the server will listen on, by the rule the server itself uses. A
 * `CM_PORT` that is set but empty counts as set.
 */
function resolveMainPort(env: ExposureCheck['env']): number {
  const raw = env.CM_PORT === undefined ? env.MCBD_PORT : env.CM_PORT;
  return parseInt(raw || '3000', 10);
}

/**
 * How the user goes on after a refusal: start with `--auth`, or run the named
 * command again. `update` has no `--auth`, and the server it is about is still
 * running, so a start would be refused as well.
 */
type WayOn = '--auth' | 'remote' | 'update';

/** The end of a sentence that sends the user back to the refused command. */
function runAgain(command: Exclude<WayOn, '--auth'>): string {
  return `run "commandmate ${command}" again.`;
}

/**
 * Say why a finding that is not this installation's to close is in the way.
 *
 * @param verdict - What was found
 * @param wayOn - How the user goes on once it is out of the way
 * @param nothingChanged - Whether everything is as it was before the command
 */
function describeFinding(
  verdict: Exclude<ExposureVerdict, { kind: 'safe' }>,
  wayOn: WayOn,
  nothingChanged: boolean
): Refusal {
  if (verdict.kind === 'exposed') {
    return {
      reason:
        `port ${verdict.port} may still be published by ${verdict.provider} ` +
        `(recorded in ${verdict.path}).`,
      nextSteps: [
        `Run "commandmate remote stop" from the installation that opened it (${dirname(verdict.path)}), ` +
          (wayOn === '--auth' ? 'or start with --auth.' : `then ${runAgain(wayOn)}`),
      ],
      summary: `session of another installation in the way, provider=${verdict.provider}`,
      nothingChanged,
    };
  }

  const next =
    verdict.what === 'marker-list'
      ? 'Check the permissions of that directory' +
        (wayOn === '--auth' ? ', or start with --auth.' : `, then ${runAgain(wayOn)}`)
      : 'Check that no session is open, then delete that file' +
        (wayOn === '--auth' ? ', or start with --auth.' : ` and ${runAgain(wayOn)}`);
  return {
    reason: `${UNREADABLE[verdict.what]} (${verdict.path}).`,
    nextSteps: [`${next} ${GUIDE}`],
    summary: `remote session ${verdict.what} not readable`,
    nothingChanged,
  };
}

/**
 * Say why this installation's own session is still in the way after closing it
 * was tried.
 *
 * `remote stop` is suggested only while the record is still that session's: with
 * another one in its place it would close what another terminal just opened.
 *
 * @param session - The session, as it was recorded
 * @param port - The port it was published on
 * @param closed - Whether closing it was confirmed
 * @param stillRecorded - Whether its record is still the one on disk
 * @param wayOn - How the user goes on once it is out of the way
 */
function describeOwnSession(
  { provider, handle }: RemoteState,
  port: number,
  closed: boolean,
  stillRecorded: boolean,
  wayOn: WayOn
): Refusal {
  const summary = `earlier session provider=${provider} reverted=${closed} recorded=${stillRecorded}`;

  if (closed && stillRecorded) {
    return {
      reason:
        `the earlier ${provider} session is no longer open, ` +
        'but its record could not be removed.',
      nextSteps: [
        `Delete ${getRemoteStatePath()} and ` +
          (wayOn === '--auth' ? 'start again.' : runAgain(wayOn)),
      ],
      summary,
      nothingChanged: false,
    };
  }
  if (closed) {
    return {
      reason:
        `another "commandmate remote" recorded a session on port ${port} ` +
        'while the earlier one was being closed.',
      nextSteps: [
        'Check it with "commandmate remote status"' +
          (wayOn === '--auth' ? ', or start with --auth.' : ` before you ${runAgain(wayOn)}`),
      ],
      summary,
      nothingChanged: false,
    };
  }

  const unconfirmed =
    `the earlier ${provider} session on port ${port} could not be confirmed closed; ` +
    'it may still be reachable.';
  if (!stillRecorded) {
    return {
      reason: `${unconfirmed} ${describeUnrecordedSession(handle)}`,
      nextSteps: [wayOn === '--auth' ? 'Or start with --auth.' : `Then ${runAgain(wayOn)}`],
      summary,
      nothingChanged: false,
    };
  }
  return {
    reason: unconfirmed,
    nextSteps: [
      'Run "commandmate remote stop", ' +
        (wayOn === '--auth' ? 'or start with --auth.' : `then ${runAgain(wayOn)}`),
      describeWayOut(handle),
    ],
    summary,
    nothingChanged: false,
  };
}

/**
 * Make sure that a server about to be started is not published without a token,
 * closing this installation's own leftover session when that is what is in the
 * way (Issue #5021).
 *
 * Goes on only when closing was confirmed AND a second look at every record
 * finds nothing. Either alone is not enough: another terminal can record a
 * session meanwhile, and a record can vanish while its session stays open.
 * Nothing is awaited after that second look, so the caller must not wait for
 * anything else either before it acts on the answer.
 *
 * Says nothing, and loads nothing, when nothing is in the way.
 *
 * @param check - The server and who asks
 * @returns Whether a session was closed
 * @throws {ExposureRefusedError} When the server must not be started
 */
export async function clearExposure(check: ExposureCheck): Promise<boolean> {
  const { command, env } = check;
  const auth = {
    tokenValid: isValidTokenHash(env.CM_AUTH_TOKEN_HASH),
    scope: env.CM_AUTH_SCOPE,
  };
  if (isMainPortProtected(auth)) return false;

  const mainPort = resolveMainPort(env);
  const judge = (): ExposureVerdict =>
    judgeExposure({ mainPort, ...auth, records: inspectRemoteRecords() });
  const first = judge();
  if (first.kind === 'safe') return false;

  let wayOn: WayOn = '--auth';
  let head = 'Refusing to start without authentication: ';
  if (command === 'update') {
    wayOn = 'update';
    head =
      'Cannot update: the restarted server would accept requests without authentication ' +
      `on port ${mainPort}, and `;
  } else if (auth.tokenValid) {
    // With a usable token and still unprotected, this is `remote --auth
    // remote-only`: the port made for the phone does ask for the token.
    wayOn = 'remote';
    head = `Refusing to start: port ${mainPort} would accept requests without authentication, and `;
  }

  if (first.kind === 'unknown' || first.place === 'other') {
    throw new ExposureRefusedError(head, describeFinding(first, wayOn, true));
  }

  const { path, port, provider } = first;
  const found = inspectRemoteState(path);
  if (found.kind !== 'record') {
    // Changed since it was judged a moment ago, so there is no handle to close.
    const unreadable = { kind: 'unknown', place: 'own', what: 'record', path } as const;
    throw new ExposureRefusedError(head, describeFinding(unreadable, wayOn, true));
  }
  const session = found.state;

  // A server that answers on the published port may be the one the session was
  // opened for, and somebody may be using it right now.
  const stopping = await check.portBeingStopped?.();
  if (stopping !== port && (await isPortInUse(PUBLISHED_HOST, port))) {
    throw new ExposureRefusedError(head, {
      reason:
        `port ${port} may still be published by ${provider}, and something is already ` +
        `listening on ${PUBLISHED_HOST}:${port}, so the session was not closed.`,
      nextSteps: ['Stop the server on that port first, or choose another port.'],
      summary: `published port in use, session left open, provider=${provider}`,
      nothingChanged: true,
    });
  }

  const closed = await closeRemoteSession(session, check.listProviders);
  reportStopOutcome(closed.outcome);
  if (closed.error !== undefined) {
    logger.error(`Failed to close the ${provider} session: ${closed.error}`);
  }
  logSecurityEvent({
    timestamp: new Date().toISOString(),
    command,
    action: closed.ok ? 'success' : 'failure',
    details: `${command}: earlier session provider=${provider} reverted=${closed.ok}`,
  });

  const stillRecorded = isRemoteStateOnDisk(session);
  const second = judge();
  if (closed.ok && !stillRecorded) {
    const replaced = second.kind === 'exposed' && second.place === 'own';
    if (!replaced) logger.success(`The earlier ${provider} session is no longer open.`);
    if (second.kind === 'safe') return true;
    if (!replaced) {
      throw new ExposureRefusedError(head, describeFinding(second, wayOn, false));
    }
  }
  throw new ExposureRefusedError(
    head,
    describeOwnSession(session, port, closed.ok, stillRecorded, wayOn)
  );
}
