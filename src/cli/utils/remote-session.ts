/**
 * Closing a session that `commandmate remote` opened, and what to tell the user
 * when that cannot be confirmed (Issues #1937, #5020, #5021).
 *
 * Design: `docs/design/remote-qr-pairing-1937.md` §6.3, §7.4.
 *
 * Apart from the `remote` command because it is not the only one that has to
 * close a session. The Providers are passed in, and only their types are
 * imported: loading them is left to the commands that close something.
 *
 * @module remote-session
 */

import { getErrorMessage } from '../types';
import type {
  RemoteHandle,
  RemoteProvider,
  RemoteProviderId,
  StopOutcome,
} from '../../lib/remote';
import { consumePairingHandoff } from '../../lib/security/pairing-code';
import { CLILogger } from './logger';
import { getRemoteStatePath, removeOwnRemoteState, type RemoteState } from './remote-state';

const logger = new CLILogger();

/** Lists the Providers, right away or once they are loaded. */
export type ListProviders = () => readonly RemoteProvider[] | Promise<readonly RemoteProvider[]>;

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
