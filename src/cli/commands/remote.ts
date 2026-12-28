/**
 * remote Command - expose this server to a phone and pair it with a QR code
 * Issue #1937 (R9). Design: `docs/design/remote-qr-pairing-1937.md` §5, §6.2.
 *
 *   commandmate remote            # up (default): start, publish, show the QR
 *   commandmate remote status     # Provider / URL / expiry / pairing state
 *   commandmate remote stop       # close the door, keeping the server running
 *   commandmate remote pair       # show a new pairing link, same URL (Issue #3127)
 *
 *   commandmate remote --auth remote-only   # only the phone's route authenticates
 *
 * ## What lives here rather than in a Provider (§6.2)
 *
 * Two things, and both for the same reason — they are decisions about an
 * IRREVERSIBLE act (putting this machine on a network it was not on), and a
 * decision buried in a probe helper is a decision nobody reviews:
 *
 *  1. **Which Provider runs.** `detectRemoteProviders()` returns every Provider
 *     in preference order and picks none. "Tailscale first, and never fall
 *     through to a public tunnel on its own" is a rule about selection, so it
 *     is written here, once, as {@link selectProvider}.
 *  2. **Whether a public tunnel may be created at all.** A prompt inside a
 *     Provider would have to re-derive interactive-vs-not per Provider, and its
 *     answer would be invisible to the caller that has to honour `--yes`.
 *
 * ## How far the token reaches (Issue #2489)
 *
 * `--auth all` (the default) authenticates every listener, which is what #1937
 * shipped. `--auth remote-only` runs a SECOND loopback listener, points the
 * Provider at that one alone, and exempts the original from authentication — so
 * the phone still pairs and the PC in front of the machine keeps working. The
 * exemption is decided by which listener a request arrived on, never by its
 * source address: a Provider's upstream IS 127.0.0.1, so every IP- and
 * header-based answer here fails open. See `src/lib/ws-server.ts`'s ingress
 * section for the full argument.
 *
 * ## What this command deliberately does not have
 *
 *  - **`--token`.** `remote` is the side that MINTS a token; one supplied from
 *    outside has no hash on the server to match (§5.1).
 *  - **`--auto-yes` in any form.** Auto-Yes state is an in-memory map that is
 *    empty at server start, so a freshly started server has it off for every
 *    worktree. Not offering a flag is what keeps it that way (§5.5); a test
 *    pins that the launch env carries no Auto-Yes key either.
 *  - **Anything that stops the server on expiry.** `--expires` closes the
 *    outside door only. A `commandmate stop` on a timer would take the user's
 *    local session down along with the remote one (§5.3).
 */

import { Command } from 'commander';

import { ExitCode, getErrorMessage } from '../types';
import type { RemoteOptions } from '../types';
import {
  QUICK_TUNNEL_APPROVAL_QUESTION,
  QUICK_TUNNEL_APPROVAL_REQUIRED,
  QUICK_TUNNEL_APPROVAL_WARNING,
} from '../config/security-messages';
import { DaemonManager } from '../utils/daemon';
import { getPidFilePath } from '../utils/env-setup';
import { CLILogger } from '../utils/logger';
import { closeReadline, confirm, isInteractive } from '../utils/prompt';
import { formatQrForTerminal } from '../utils/qr-terminal';
import {
  REMOTE_STATE_SCHEMA_VERSION,
  completeRemoteState,
  getRemoteStatePath,
  isRemoteStateOnDisk,
  openRemoteState,
  parseRemoteState,
  readRemoteState,
  removeOwnRemoteState,
  restoreRemoteState,
  writeRemoteState,
  type RemoteAuthScope,
  type RemoteState,
} from '../utils/remote-state';
import { reissuePairingCode, type PairingReissueFailure } from '../utils/remote-pairing';
import { loadEffectiveEnv } from '../utils/server-url';
import { logSecurityEvent } from '../utils/security-logger';
import { waitForServer } from '../utils/server-ready';
import { verifyLaunchedServer } from '../utils/server-identity';
import {
  createRemoteProviders,
  detectRemoteProviders,
  findFreeLoopbackPort,
  type ProviderCandidate,
  type RemoteHandle,
  type RemoteProviderId,
  type StopOutcome,
} from '../../lib/remote';
import { ProviderStartError, letPendingSignalsLand } from '../../lib/remote/types';
import { generateToken, hashToken, parseDuration } from '../../lib/security/auth';
import {
  consumePairingHandoff,
  createPairingHandoff,
  getDefaultPairingFilePath,
  type CreatedPairing,
} from '../../lib/security/pairing-code';
import { existsSync } from 'fs';
import { runStart, type StartResult } from './start';

const logger = new CLILogger();

/** Default remote-session TTL. Follows `parseDuration`'s 1h-30d range (§5.1). */
export const DEFAULT_REMOTE_EXPIRES = '8h';

/** Default pairing-code TTL (§5.1). See {@link parsePairingDuration}. */
export const DEFAULT_PAIRING_EXPIRES = '10m';

/** Shortest pairing window: below a minute the QR cannot be scanned in time. */
export const MIN_PAIRING_TTL_MS = 60 * 1000;

/**
 * Longest pairing window.
 *
 * The handoff file holds the plaintext session token until the code is used
 * (§7.2), so this bound is the maximum time that plaintext sits on disk. It is
 * deliberately far below `--expires`' 30-day ceiling.
 */
export const MAX_PAIRING_TTL_MS = 24 * 60 * 60 * 1000;

/** What the user may type after `--provider`, and what it resolves to. */
export const REMOTE_PROVIDER_ALIASES: Readonly<Record<string, RemoteProviderId>> = {
  tailscale: 'tailscale-serve',
  'tailscale-serve': 'tailscale-serve',
  cloudflare: 'cloudflare-quick',
  'cloudflare-quick': 'cloudflare-quick',
};

/**
 * Providers that publish to the open internet rather than to a private network.
 *
 * Membership here is what triggers the explicit approval below, so this list —
 * not a Provider's own opinion of itself — is the thing to check when a
 * Provider is added.
 */
export const PUBLIC_TUNNEL_PROVIDERS: readonly RemoteProviderId[] = ['cloudflare-quick'];

/**
 * Every environment variable `remote` adds to the server it starts, and no
 * other (§9.1).
 *
 * All three are already-existing keys or a path:
 *
 *  - `CM_AUTH_TOKEN_HASH` / `CM_AUTH_EXPIRE` — what `start --auth` sets.
 *  - `CM_REMOTE_PAIRING_FILE` — a PATH, not a secret. The plaintext token and
 *    the pairing hash live in the 0600 file it names, because a pane spawned by
 *    `src/lib/tmux/**` inherits the server's environment wholesale, so anything
 *    put here would be readable by the very agents CommandMate is driving
 *    (§7.2).
 *
 *  - `CM_AUTH_SCOPE` — the `--auth` value (#2489). Not a secret and not a path:
 *    the string `all` or `remote-only`, which is what `middleware.ts` and
 *    `ws-server.ts` read to decide whether the local listener may skip the
 *    token. Always exported, including for `all`, so the server is told what
 *    was chosen rather than inferring it from a missing variable.
 *
 * `tests/unit/cli/commands/remote-launch-env-1937.test.ts` holds the measured
 * set to this declaration in BOTH directions, the way
 * `agent-launch-plan-secrets-1933.test.ts` does for `prepareLaunch`. Adding a
 * key without adding it here goes red; so does removing one.
 */
export const REMOTE_LAUNCH_ENV_KEYS = [
  'CM_AUTH_TOKEN_HASH',
  'CM_AUTH_EXPIRE',
  'CM_REMOTE_PAIRING_FILE',
  'CM_AUTH_SCOPE',
] as const;

/**
 * The measured set for `--auth remote-only` (Issue #2489).
 *
 * One key more than {@link REMOTE_LAUNCH_ENV_KEYS}, and declared separately
 * rather than as an "optional extra" so the exact-set measurement keeps working
 * in BOTH directions for BOTH modes. A conditional key checked against a single
 * list would be a list that describes neither mode.
 */
export const REMOTE_ONLY_LAUNCH_ENV_KEYS = [
  ...REMOTE_LAUNCH_ENV_KEYS,
  'CM_REMOTE_INGRESS_PORT',
] as const;

/** Inputs of {@link buildRemoteLaunchEnv}. */
export interface RemoteLaunchEnvInput {
  /** SHA-256 of the session token. The token itself never reaches the env. */
  authTokenHash: string;
  /** The `--expires` duration string, verbatim, for `computeExpireAt()`. */
  authExpire: string;
  /** Absolute path of the 0600 pairing handoff file. */
  pairingFilePath: string;
  /** Issue #2489: how far authentication reaches. */
  authScope: RemoteAuthScope;
  /**
   * Issue #2489: the loopback port the server opens for the Provider.
   *
   * Required when `authScope` is `remote-only` and meaningless otherwise — the
   * server refuses `remote-only` without it and falls back to authenticating
   * every listener, so passing one mode's value with the other mode's scope
   * cannot silently produce a half-open server.
   */
  remoteIngressPort?: number;
}

/** Pairing state as reported by `remote status` (§5.4). */
export type PairingState = 'unused' | 'consumed' | 'expired';

/**
 * Build the exact environment `remote` contributes to the server it starts.
 *
 * Returned as a plain map rather than written straight into `process.env` so
 * the contribution is a value a test can compare against
 * {@link REMOTE_LAUNCH_ENV_KEYS} — "what did remote add" is otherwise only
 * observable by diffing a global.
 *
 * @param input - Hash, expiry, handoff path and auth scope
 * @returns Those variables, and nothing else
 */
export function buildRemoteLaunchEnv(input: RemoteLaunchEnvInput): Record<string, string> {
  const env: Record<string, string> = {
    CM_AUTH_TOKEN_HASH: input.authTokenHash,
    CM_AUTH_EXPIRE: input.authExpire,
    CM_REMOTE_PAIRING_FILE: input.pairingFilePath,
    CM_AUTH_SCOPE: input.authScope,
  };
  if (input.authScope === 'remote-only' && input.remoteIngressPort !== undefined) {
    env.CM_REMOTE_INGRESS_PORT = String(input.remoteIngressPort);
  }
  return env;
}

/**
 * Copy the launch env into `process.env`, where `daemon.ts` reads it.
 *
 * `runStart` -> `DaemonManager.start()` builds the child environment from
 * `process.env` plus `.env`, exactly as `start --auth` does, so this is the
 * hand-off point. Note what is NOT here: `CM_BIND` is neither read nor written
 * by `remote`, so a user already running `CM_BIND=0.0.0.0` keeps that setting
 * and a user on the 127.0.0.1 default keeps that one (§9.1).
 *
 * @param env - Output of {@link buildRemoteLaunchEnv}
 * @returns A function restoring the previous values, used on the rollback paths
 */
export function applyRemoteLaunchEnv(env: Record<string, string>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/**
 * Parse a `--pairing-expires` duration.
 *
 * `parseDuration()` from `auth-config` is NOT reused here even though `remote`
 * uses it for `--expires`: its floor is 1 hour, and the pairing default is ten
 * minutes. Raising that floor would loosen `CM_AUTH_EXPIRE` for every caller of
 * a shared function, so the short-lived case gets its own bounds instead.
 *
 * @param value - Duration string (`Nm` or `Nh`)
 * @returns Duration in milliseconds
 * @throws Error when the format is wrong or the value is out of range
 */
export function parsePairingDuration(value: string): number {
  const match = value.match(/^(\d+)([mh])$/);
  if (!match) {
    throw new Error(`Invalid duration format: "${value}". Use Nm or Nh (e.g., "10m", "1h")`);
  }

  const ms = parseInt(match[1], 10) * (match[2] === 'h' ? 60 * 60 * 1000 : 60 * 1000);

  if (ms < MIN_PAIRING_TTL_MS) {
    throw new Error(`Pairing window too short: minimum is 1m. Got: "${value}"`);
  }
  if (ms > MAX_PAIRING_TTL_MS) {
    throw new Error(`Pairing window too long: maximum is 24h. Got: "${value}"`);
  }

  return ms;
}

/**
 * What the user may type after `--auth`, and the default when they type nothing.
 *
 * Issue #2489. `all` is the default deliberately: `remote-only` leaves every
 * process on this machine — including the agents CommandMate itself runs in tmux
 * — able to reach the API without a token, which is the same exposure as a
 * CommandMate started without `--auth` at all, and weaker than `all`. Opting
 * into that is the user's call to make, not a default to inherit.
 */
export const REMOTE_AUTH_SCOPES: readonly RemoteAuthScope[] = ['all', 'remote-only'];

/** Auth scope applied when `--auth` is not given (Issue #2489). */
export const DEFAULT_REMOTE_AUTH_SCOPE: RemoteAuthScope = 'all';

/**
 * Where the `remote-only` ingress listener lives (Issue #2489).
 *
 * The literal loopback address, matching `REMOTE_INGRESS_BIND` in `server.ts`:
 * both Providers dial `http://127.0.0.1:<port>`, and the listener must not be
 * reachable from anywhere else.
 */
export const REMOTE_INGRESS_HOST = '127.0.0.1';

/**
 * Loopback bind addresses that keep the local listener off the network.
 *
 * Issue #2489: `remote-only` makes the local listener unauthenticated, so it is
 * refused when the server would bind anywhere a second machine can reach —
 * otherwise "local means trusted" quietly becomes "the LAN means trusted".
 * `server.ts` re-checks this against its own effective `CM_BIND`; this copy is
 * what turns the mistake into an exit code instead of a degraded server.
 */
const LOOPBACK_BINDS: readonly string[] = ['127.0.0.1', 'localhost', '::1', '[::1]'];

/**
 * Parse an `--auth` value.
 *
 * @param value - Raw flag value; undefined means the flag was not given
 * @returns The scope to use
 * @throws Error naming the valid values, for CONFIG_ERROR
 */
export function parseAuthScope(value: string | undefined): RemoteAuthScope {
  if (value === undefined) return DEFAULT_REMOTE_AUTH_SCOPE;
  const normalized = value.trim().toLowerCase();
  const match = REMOTE_AUTH_SCOPES.find((scope) => scope === normalized);
  if (match === undefined) {
    throw new Error(
      `Unknown --auth value: "${value}". Valid values: ${REMOTE_AUTH_SCOPES.join(', ')}.`
    );
  }
  return match;
}

/**
 * The bind address the server this session starts will actually listen on.
 *
 * Read through `loadEffectiveEnv()` rather than `process.env` because that is
 * what `daemon.start()` hands the child: it layers `.env` OVER the exported
 * environment, so a `CM_BIND=0.0.0.0` written in `~/.commandmate/.env` is
 * invisible to `process.env` here and decisive for the server. Checking the
 * wrong one is how this guard would pass while the thing it guards against
 * happened anyway.
 *
 * This is the one place `remote` reads `CM_BIND`, and only in `remote-only`
 * mode — §9.1's "remote neither reads nor writes CM_BIND" still holds for every
 * other path, and `remote` never writes it.
 *
 * @returns The effective `CM_BIND`, defaulted the way `server.ts` defaults it
 */
export function resolveEffectiveBind(): string {
  return loadEffectiveEnv().CM_BIND || '127.0.0.1';
}

/**
 * @param bind - An effective `CM_BIND` value
 * @returns true when nothing outside this machine can reach that address
 */
export function isLoopbackBind(bind: string): boolean {
  return LOOPBACK_BINDS.includes(bind.trim().toLowerCase());
}

/** Outcome of applying the selection rule to a probe result. */
export interface ProviderSelection {
  /** The Provider to use, when there is one. */
  candidate?: ProviderCandidate;
  /** Why there is none. Mutually exclusive with `candidate`. */
  error?: {
    exitCode: ExitCode;
    message: string;
    /** One line per Provider, so the user sees what was tried and why it failed. */
    details: string[];
  };
}

/**
 * Apply the Provider selection rule (§6.2).
 *
 * The rule, in full:
 *
 *  - `--provider` names exactly one Provider. An unusable one is an error, not
 *    a reason to try another: the user asked for that one.
 *  - Without `--provider`, the first READY Provider in preference order wins.
 *    Preference order puts Tailscale (private tailnet) ahead of the Cloudflare
 *    Quick Tunnel (public internet).
 *  - Being chosen is never enough to be started. A Provider in
 *    {@link PUBLIC_TUNNEL_PROVIDERS} still has to clear the explicit approval
 *    in {@link approvePublicTunnel}, which is what makes "Tailscale failed, so
 *    it silently published me to the internet" impossible rather than merely
 *    unlikely.
 *  - No Provider ready is `DEPENDENCY_ERROR`, never a fallback.
 *
 * Pure: it neither probes nor prompts, so the rule can be tested without a
 * Provider being installed.
 *
 * @param candidates - `detectRemoteProviders()` output, in preference order
 * @param requested - The raw `--provider` value, if any
 * @returns The chosen candidate, or the error to exit with
 */
export function selectProvider(
  candidates: readonly ProviderCandidate[],
  requested?: string
): ProviderSelection {
  const details = candidates.map(
    ({ provider, detection }) =>
      `${provider.id}: ${describeDetection(detection.available, detection.ready)}${
        detection.reason ? ` (${detection.reason})` : ''
      }`
  );

  if (requested !== undefined) {
    const wanted = REMOTE_PROVIDER_ALIASES[requested.trim().toLowerCase()];
    if (wanted === undefined) {
      return {
        error: {
          exitCode: ExitCode.CONFIG_ERROR,
          message: `Unknown --provider value: "${requested}". Valid values: tailscale, cloudflare.`,
          details: [],
        },
      };
    }

    const match = candidates.find(({ provider }) => provider.id === wanted);
    if (match === undefined || !match.detection.ready) {
      return {
        error: {
          exitCode: ExitCode.DEPENDENCY_ERROR,
          message: `Provider "${wanted}" is not usable on this machine.`,
          details,
        },
      };
    }
    return { candidate: match };
  }

  const ready = candidates.find(({ detection }) => detection.ready);
  if (ready === undefined) {
    return {
      error: {
        exitCode: ExitCode.DEPENDENCY_ERROR,
        message:
          'No remote provider is usable on this machine. Install and log in to Tailscale, or install cloudflared.',
        details,
      },
    };
  }
  return { candidate: ready };
}

/**
 * @param available - Whether the executable exists
 * @param ready - Whether it could serve right now
 * @returns A short phrase for the `--provider` diagnosis lines
 */
function describeDetection(available: boolean, ready: boolean): string {
  if (!available) return 'not installed';
  return ready ? 'ready' : 'installed but not ready';
}

/**
 * Ask before anything public is created.
 *
 * Non-interactive without `--yes` is a refusal, not a silent yes: a scripted
 * invocation must not be able to publish the machine because nobody was there
 * to object (§6.4).
 *
 * @param options - Parsed command options (`--yes`, `--json`)
 * @returns true when the tunnel may be created
 */
async function approvePublicTunnel(options: RemoteOptions): Promise<boolean> {
  if (options.yes) {
    return true;
  }

  if (!isInteractive()) {
    logger.error(QUICK_TUNNEL_APPROVAL_REQUIRED);
    return false;
  }

  console.log(QUICK_TUNNEL_APPROVAL_WARNING);
  const approved = await confirm(QUICK_TUNNEL_APPROVAL_QUESTION, { default: false });
  closeReadline();

  if (!approved) {
    logger.info('Aborted. Nothing was exposed.');
  }
  return approved;
}

/** Host and port to dial, parsed out of the URL `runStart` reported. */
interface Endpoint {
  host: string;
  port: number;
  protocol: 'http' | 'https';
}

/**
 * @param url - URL as reported by `runStart`
 * @returns The endpoint, or null when the URL is unusable
 */
function parseEndpoint(url: string | undefined): Endpoint | null {
  if (url === undefined) return null;
  try {
    const parsed = new URL(url);
    const port = parsed.port ? parseInt(parsed.port, 10) : parsed.protocol === 'https:' ? 443 : 80;
    if (Number.isNaN(port)) return null;
    return { host: parsed.hostname, port, protocol: parsed.protocol === 'https:' ? 'https' : 'http' };
  } catch {
    return null;
  }
}

/** No server is in the way of the one this session starts. */
interface ServerCleared {
  /** Whether a running one had to be stopped for that. */
  stoppedRunning: boolean;
}

/**
 * Make sure the server this session starts is one `remote` can pair with.
 *
 * The awkward case is a server that is already running WITH auth: its token
 * hash was fixed from its own environment at startup and CommandMate never kept
 * the plaintext, so there is no cookie value a pairing could hand out, and the
 * environment of a running process cannot be added to (§1.2 C, U-4). Restarting
 * it uninvited would drop live sessions, so this stops and says why.
 *
 * @param daemonManager - Manager for the main server's PID file
 * @param options - Parsed command options (for `--yes` / interactivity)
 * @returns An exit code to stop on, or what was done to be able to continue
 */
async function ensureNoConflictingServer(
  daemonManager: DaemonManager,
  options: RemoteOptions
): Promise<ExitCode | ServerCleared> {
  if (!(await daemonManager.isRunning())) {
    return { stoppedRunning: false };
  }

  const status = await daemonManager.getStatus();

  if (status?.auth) {
    logger.error(
      `A CommandMate server is already running with authentication enabled (PID: ${status.pid}).`
    );
    logger.info(
      'Its token was fixed at startup and CommandMate did not keep the plaintext, so this session cannot pair with it.'
    );
    logger.info('Stop it with "commandmate stop" and run "commandmate remote" again.');
    return ExitCode.CONFIG_ERROR;
  }

  logger.warn(
    `A CommandMate server is already running without authentication (PID: ${status?.pid}).`
  );
  logger.info('Exposing it remotely requires restarting it with authentication enabled.');

  if (!options.yes) {
    if (!isInteractive()) {
      logger.error(
        'Refusing to restart the running server without approval. Re-run with --yes, or stop it yourself first.'
      );
      return ExitCode.CONFIG_ERROR;
    }

    const approved = await confirm('Stop it and start a new server for this remote session?', {
      default: false,
    });
    closeReadline();
    if (!approved) {
      logger.info('Aborted. The running server was left alone.');
      return ExitCode.CONFIG_ERROR;
    }
  }

  if (!(await daemonManager.stop())) {
    logger.error('Failed to stop the running server.');
    // START_FAILED, not STOP_FAILED: the command the user ran is `remote up`,
    // and what it failed to do is bring up a server it can pair with. §5.2
    // reserves STOP_FAILED for `remote stop`'s own cleanup.
    return ExitCode.START_FAILED;
  }

  return { stoppedRunning: true };
}

/**
 * Close the session an earlier `remote` recorded, before a new one is opened.
 *
 * There is one record, so opening a second session would lose the only way to
 * close the first. That one would then stay reachable, and in front of a server
 * that may no longer ask for a token on that port (Issues #5020, #5021).
 *
 * A record that cannot be read does not count as a session: `remote stop` cannot
 * act on it either, so refusing would leave the user with no way on.
 *
 * @param stoppedRunning - Whether a running server was stopped to get here
 * @returns true when nothing recorded is left open and a new one may be opened
 */
async function closeEarlierSession(stoppedRunning: boolean): Promise<boolean> {
  const earlier = readRemoteState();
  if (earlier === null) return true;

  logger.info(`Closing the earlier ${earlier.provider} session before opening a new one.`);
  const closed = await closeRemoteSession(earlier);
  reportStopOutcome(closed.outcome);
  logSecurityEvent({
    timestamp: new Date().toISOString(),
    command: 'remote',
    action: closed.ok ? 'success' : 'failure',
    details: `up: earlier session provider=${earlier.provider} reverted=${closed.ok}`,
  });

  // Read again: while this one was being closed, another terminal may have
  // recorded a session of its own, and that one is still open.
  if (closed.ok && readRemoteState() === null) {
    logger.success(`The earlier ${earlier.provider} session is no longer open.`);
    return true;
  }

  reportEarlierSessionInTheWay(earlier, closed);
  if (stoppedRunning) {
    logger.warn(
      'The CommandMate server that was running was stopped and has not been started again.'
    );
  }
  return false;
}

/**
 * Say why the earlier session keeps a new one from being opened, and what to do.
 *
 * `remote stop` is suggested only while the record is still that session's: with
 * another one in its place it would close what another terminal just opened.
 *
 * @param earlier - The earlier session, as it was recorded
 * @param closed - What closing it came to
 */
function reportEarlierSessionInTheWay(earlier: RemoteState, closed: CloseResult): void {
  const stillRecorded = isRemoteStateOnDisk(earlier);

  if (closed.ok) {
    logger.error(
      stillRecorded
        ? `The earlier ${earlier.provider} session is no longer open, but its record could not be removed, ` +
            `so nothing new was published. Delete ${getRemoteStatePath()} and run "commandmate remote" again.`
        : 'Another "commandmate remote" recorded a session while the earlier one was being closed, ' +
            'so nothing new was published. Check it with "commandmate remote status".'
    );
    return;
  }

  if (closed.error !== undefined) {
    logger.error(`Failed to close the ${earlier.provider} session: ${closed.error}`);
  }
  const unconfirmed =
    `Could not confirm that the earlier ${earlier.provider} session is closed; ` +
    'it may still be reachable. Nothing new was published. ';
  if (!stillRecorded) {
    logger.error(`${unconfirmed}${describeUnrecordedSession(earlier.handle)}`);
    return;
  }
  logger.error(
    `${unconfirmed}Run "commandmate remote stop" before starting a server without authentication.`
  );
  logger.info(describeWayOut(earlier.handle));
}

/**
 * What is left to do when `remote stop` keeps failing. Only for a record that is
 * still this session's: it tells the user to delete that file.
 *
 * @param handle - The session that could not be closed
 * @returns The line to show
 */
function describeWayOut(handle: RemoteHandle): string {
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
function describeUnrecordedSession(handle: RemoteHandle): string {
  return (
    'It is no longer recorded, so "commandmate remote stop" cannot close it. ' +
    `Check ${describeClue(handle)} before starting a server without authentication.`
  );
}

/**
 * Say something where failing to say it must not stop the cleanup.
 *
 * @param tell - Shows a line or writes a log entry
 */
function tellSafely(tell: () => void): void {
  try {
    tell();
  } catch {
    // Nobody is left to tell, for example after the terminal was closed. What
    // was opened still has to be closed (Issue #5020).
  }
}

/** What ends `remote` from outside: Ctrl+C, a plain `kill`, a closed terminal. */
const CANCEL_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/** Cancel handling for the part of `up` that can still be undone. */
interface CancelWatch {
  signal: AbortSignal;
  /** Remove this watch's own listeners. Safe to call more than once. */
  dispose: () => void;
}

/**
 * Turn Ctrl+C, and the other ways to end `remote`, into an abort signal.
 *
 * The listener only records the request: the main flow does the cleanup, in one
 * place, so it cannot run twice. It stays attached after the first signal
 * because removing it would let a second one kill the process mid-cleanup.
 *
 * @param isOpening - Whether there is already a session to close
 * @returns The signal, and the way to detach
 */
function watchForCancel(isOpening: () => boolean): CancelWatch {
  const controller = new AbortController();
  const onCancel = (): void => {
    if (controller.signal.aborted) return;
    controller.abort();
    tellSafely(() =>
      logger.warn(
        isOpening()
          ? 'Cancelling: closing the remote session.'
          : 'Cancelling: nothing will be published.'
      )
    );
  };
  // Writing to a terminal that is gone is reported as an `error` event, and one
  // nobody listens to ends the process before the cleanup has.
  const ignoreOutputError = (): void => undefined;
  const outputs = [process.stdout, process.stderr];

  for (const name of CANCEL_SIGNALS) process.on(name, onCancel);
  for (const output of outputs) output.on('error', ignoreOutputError);
  return {
    signal: controller.signal,
    dispose: () => {
      for (const name of CANCEL_SIGNALS) process.removeListener(name, onCancel);
      for (const output of outputs) output.removeListener('error', ignoreOutputError);
    },
  };
}

/**
 * Wait for a check, but no longer than until the user cancels.
 *
 * The caller must look at `signal.aborted` before using the answer: when both
 * arrive together, the cancel wins.
 *
 * @param signal - The cancel signal
 * @param check - Starts the check; not called when already cancelled
 * @returns The answer, or undefined when cancelled first
 */
async function untilCancelled<T>(
  signal: AbortSignal,
  check: () => Promise<T>
): Promise<T | undefined> {
  if (signal.aborted) return undefined;

  let onAbort = (): void => undefined;
  const cancelled = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    // race() also handles a rejection of the check that arrives after the cancel.
    return await Promise.race([check(), cancelled]);
  } catch (error) {
    if (signal.aborted) return undefined;
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** What this invocation has put in place, and so what a rollback has to undo. */
interface RemoteLaunch {
  daemonManager: DaemonManager;
  /** Where the handoff file goes; the server was given this same path. */
  pairingFilePath: string;
  /** Undo for {@link applyRemoteLaunchEnv}. */
  restoreEnv: () => void;
  /** Answer of `runStart`, or null before it answered. */
  started: StartResult | null;
  /** The outside door, as far as it was opened. */
  owned: OwnedSession;
}

/** The choices a session is opened with. */
interface RemoteSessionPlan {
  provider: ProviderCandidate['provider'];
  authScope: RemoteAuthScope;
  sessionToken: string;
  remoteIngressPort: number | undefined;
  /** The `--port` value. */
  port: RemoteOptions['port'];
  pairingTtlMs: number;
  expiresMs: number;
}

/** A published and recorded session. */
interface OpenedSession {
  state: RemoteState;
  pairingCode: string;
  serverUrl: string | undefined;
  openedAt: number;
}

/** What the Provider opened or was about to open, and what was recorded of it. */
interface OwnedSession {
  /** Null until there may be something to close. */
  handle: RemoteHandle | null;
  /** The record this invocation wrote last, or null when it wrote none. */
  record: RemoteState | null;
  /** Exact contents of the record that the opening one replaced. */
  earlier: Buffer | null;
  /** Why the opening record could not be written. */
  recordFailure: string | null;
  /** Another command replaced or removed the opening record. */
  changedByAnother: boolean;
  /** Whether closing it was confirmed, or null while nobody has tried. */
  closed: boolean | null;
}

/** What closing one session came to. */
interface CloseResult {
  ok: boolean;
  outcome?: StopOutcome;
  error?: string;
}

/**
 * Run the `up` flow: choose a Provider, start the server, verify it, publish it
 * and show the pairing link (§5.3).
 *
 * Nothing is published unless the server started here is listening, alive and
 * proven to be ours. Until the session is published and recorded, Ctrl+C cancels
 * and closes whatever was opened.
 *
 * @param options - Parsed command options
 * @returns The exit code the caller should terminate with
 */
export async function runRemoteUp(options: RemoteOptions): Promise<ExitCode> {
  const expires = options.expires ?? DEFAULT_REMOTE_EXPIRES;
  const pairingExpires = options.pairingExpires ?? DEFAULT_PAIRING_EXPIRES;

  let expiresMs: number;
  try {
    expiresMs = parseDuration(expires);
  } catch (error) {
    logger.error(`Invalid --expires value: ${getErrorMessage(error)}`);
    return ExitCode.CONFIG_ERROR;
  }

  let pairingTtlMs: number;
  try {
    pairingTtlMs = parsePairingDuration(pairingExpires);
  } catch (error) {
    logger.error(`Invalid --pairing-expires value: ${getErrorMessage(error)}`);
    return ExitCode.CONFIG_ERROR;
  }

  // Issue #2489. Both checks happen BEFORE any Provider is probed: neither an
  // unknown `--auth` value nor a LAN-facing bind should cost the user a
  // `tailscale serve` that then has to be reverted.
  let authScope: RemoteAuthScope;
  try {
    authScope = parseAuthScope(options.auth);
  } catch (error) {
    logger.error(getErrorMessage(error));
    return ExitCode.CONFIG_ERROR;
  }

  if (authScope === 'remote-only') {
    const bind = resolveEffectiveBind();
    if (!isLoopbackBind(bind)) {
      logger.error(
        `--auth remote-only requires a loopback CM_BIND, but this server would bind to ${bind}.`
      );
      logger.info(
        'In this mode the local listener answers without a token, so a non-loopback bind would ' +
          'extend that to every host that can reach this machine.'
      );
      logger.info('Set CM_BIND=127.0.0.1, or run "commandmate remote --auth all".');
      logSecurityEvent({
        timestamp: new Date().toISOString(),
        command: 'remote',
        action: 'failure',
        details: `up: remote-only refused (CM_BIND=${bind})`,
      });
      return ExitCode.CONFIG_ERROR;
    }
  }

  // 1. Probe every Provider, then apply the selection rule here (§6.2).
  const candidates = await detectRemoteProviders();
  const selection = selectProvider(candidates, options.provider);
  if (selection.error !== undefined || selection.candidate === undefined) {
    const failure = selection.error;
    logger.error(failure?.message ?? 'No remote provider is usable on this machine.');
    for (const line of failure?.details ?? []) {
      logger.info(`  ${line}`);
    }
    logSecurityEvent({
      timestamp: new Date().toISOString(),
      command: 'remote',
      action: 'failure',
      details: `up: no provider selected (${failure?.exitCode ?? ExitCode.DEPENDENCY_ERROR})`,
    });
    return failure?.exitCode ?? ExitCode.DEPENDENCY_ERROR;
  }

  const { provider } = selection.candidate;
  logger.success(`Provider: ${provider.id}`);

  if (PUBLIC_TUNNEL_PROVIDERS.includes(provider.id) && !(await approvePublicTunnel(options))) {
    logSecurityEvent({
      timestamp: new Date().toISOString(),
      command: 'remote',
      action: 'failure',
      details: `up: public tunnel not approved (${provider.id})`,
    });
    return ExitCode.CONFIG_ERROR;
  }

  // 2. A server already up cannot be given a pairing file after the fact.
  const daemonManager = new DaemonManager(getPidFilePath());
  const cleared = await ensureNoConflictingServer(daemonManager, options);
  if (typeof cleared === 'number') {
    return cleared;
  }

  // Only now, so that a run refused above leaves the earlier session alone.
  if (!(await closeEarlierSession(cleared.stoppedRunning))) return ExitCode.START_FAILED;

  // 3. The file a previous session left holds that session's plaintext token.
  const pairingFilePath = getDefaultPairingFilePath();
  consumePairingHandoff(pairingFilePath);

  // Never persisted in plaintext except in the 0600 handoff file, which is
  // written just before publishing and deleted on the first successful pairing.
  const sessionToken = generateToken();

  // 4. Issue #2489: in `remote-only` the Provider gets a socket of its own, so
  // "which listener did this arrive on" can answer "does this need a token".
  // Picked here rather than by the server because the Provider is started from
  // this process and has to be pointed somewhere; the server re-validates the
  // value and falls back to authenticating everything if it cannot use it.
  let remoteIngressPort: number | undefined;
  if (authScope === 'remote-only') {
    try {
      remoteIngressPort = await findFreeLoopbackPort();
    } catch (error) {
      logger.error(`Could not reserve a loopback port for the remote listener: ${getErrorMessage(error)}`);
      return ExitCode.START_FAILED;
    }
  }

  // 5. Start, verify and publish. From here until the session is recorded, Ctrl+C
  // cancels, and every way out that did not publish goes through one rollback.
  const owned: OwnedSession = {
    handle: null,
    record: null,
    earlier: null,
    recordFailure: null,
    changedByAnother: false,
    closed: null,
  };
  const cancel = watchForCancel(() => owned.handle !== null);
  let session: OpenedSession | ExitCode;
  try {
    const restoreEnv = applyRemoteLaunchEnv(
      buildRemoteLaunchEnv({
        authTokenHash: hashToken(sessionToken),
        authExpire: expires,
        pairingFilePath,
        authScope,
        remoteIngressPort,
      })
    );
    session = await openSessionOrRollback(
      { provider, authScope, sessionToken, remoteIngressPort, port: options.port, pairingTtlMs, expiresMs },
      { daemonManager, pairingFilePath, restoreEnv, started: null, owned },
      cancel.signal
    );
  } finally {
    cancel.dispose();
  }
  if (typeof session === 'number') {
    return session;
  }

  // 6. The one and only display of the pairing code.
  announceSession(session, options);
  return ExitCode.SUCCESS;
}

/**
 * Open the session, or undo everything this invocation put in place.
 *
 * @param plan - What to open
 * @param launch - What there is to undo
 * @param signal - The cancel signal
 * @returns The published session, or the exit code of the failure
 */
async function openSessionOrRollback(
  plan: RemoteSessionPlan,
  launch: RemoteLaunch,
  signal: AbortSignal
): Promise<OpenedSession | ExitCode> {
  let result: OpenedSession | ExitCode;
  try {
    const endpoint = await launchVerifiedServer(plan, launch, signal);
    result =
      typeof endpoint === 'number' ? endpoint : await publishSession(plan, launch, endpoint, signal);
  } catch (error) {
    await rollback(launch, signal);
    throw error;
  }
  if (typeof result === 'number') {
    await rollback(launch, signal);
  }
  return result;
}

/**
 * Start the server and prove that it is the one that may be published.
 *
 * Undoes nothing itself: a returned exit code tells the caller to roll back.
 *
 * @param plan - What to open
 * @param launch - Receives the answer of `runStart`
 * @param signal - The cancel signal
 * @returns The endpoint of the verified server, or the exit code to stop on
 */
async function launchVerifiedServer(
  plan: RemoteSessionPlan,
  launch: RemoteLaunch,
  signal: AbortSignal
): Promise<Endpoint | ExitCode> {
  const { remoteIngressPort } = plan;

  // Through the existing exit-free core. Not reimplemented: `runStart` already
  // owns .env loading, the daemon spawn, and telling a server that opened from
  // one that exited or is still starting.
  logger.info('Starting the CommandMate server...');
  const started = await runStart({ daemon: true, port: plan.port }, { signal, callerStops: true });
  launch.started = started;
  if (!started.ok) {
    return started.exitCode;
  }
  if (signal.aborted) {
    return ExitCode.START_FAILED;
  }
  // Unlike `start --daemon`, "still starting" is fatal here: fronting a socket
  // that never opened hands the user a public URL that answers nothing.
  if (started.outcome === 'starting') {
    logger.error('The server did not start listening in time.');
    return ExitCode.START_FAILED;
  }

  const endpoint = parseEndpoint(started.url);
  if (endpoint === null) {
    logger.error(`Could not determine the server endpoint from "${started.url}".`);
    return ExitCode.START_FAILED;
  }

  // `runStart` watched the port from its own reading of the configuration. The
  // endpoint checked here is the reported one, which is what gets published.
  logger.info('Waiting for the server to become ready...');
  const listening = await untilCancelled(signal, () => waitForServer(endpoint.host, endpoint.port));
  if (signal.aborted) {
    return ExitCode.START_FAILED;
  }
  if (!listening) {
    logger.error('The server did not start listening in time.');
    return ExitCode.START_FAILED;
  }
  logger.success(`Server: ${started.url} (pid ${started.pid})`);

  // Issue #2489: the remote listener is fatal in exactly the same way. The
  // server refuses `remote-only` rather than dying when it cannot open this
  // socket — it must not take the user's local session down — so its absence
  // reaches us as a port that never answers, and publishing a URL that fronts
  // it would hand the user a QR code for nothing. Roll the whole session back.
  if (remoteIngressPort !== undefined) {
    const remoteListening = await untilCancelled(signal, () =>
      waitForServer(REMOTE_INGRESS_HOST, remoteIngressPort)
    );
    if (signal.aborted) {
      return ExitCode.START_FAILED;
    }
    if (!remoteListening) {
      logger.error(
        `The server did not open its remote listener on ${REMOTE_INGRESS_HOST}:${remoteIngressPort} in time.`
      );
      logger.info('Nothing was published. Re-run, or use "commandmate remote --auth all".');
      return ExitCode.START_FAILED;
    }
    logger.success(`Remote listener: ${REMOTE_INGRESS_HOST}:${remoteIngressPort} (authentication required)`);
  }

  // Issue #3087: a listening port is not proof that it is OUR server. An
  // orphan from an earlier `start --daemon` (no authentication) can hold the
  // port while the server started above dies on EADDRINUSE, and every TCP
  // check passes against it. Before the irreversible step, the exact port to
  // be published must refuse an unknown token (authentication is on) and
  // accept the token minted for this session (only the server launched with
  // its hash can). Anything short of both is a refusal: nothing is published.
  const identity = await untilCancelled(signal, () =>
    verifyLaunchedServer({
      protocol: endpoint.protocol,
      host: remoteIngressPort !== undefined ? REMOTE_INGRESS_HOST : endpoint.host,
      port: remoteIngressPort ?? endpoint.port,
      sessionToken: plan.sessionToken,
    })
  );
  if (signal.aborted || identity === undefined) {
    return ExitCode.START_FAILED;
  }
  if (!identity.ok) {
    logger.error(`Refusing to publish: ${identity.reason}.`);
    logger.info(
      'Nothing was published. Another process may be holding the port (for example an earlier ' +
        'CommandMate server that was not stopped). Stop it and re-run "commandmate remote".'
    );
    logSecurityEvent({
      timestamp: new Date().toISOString(),
      command: 'remote',
      action: 'failure',
      details: `up: listener identity not verified, nothing published (${plan.provider.id})`,
    });
    return ExitCode.START_FAILED;
  }

  return endpoint;
}

/**
 * Mint the pairing code, open the outside door and record the session.
 *
 * Must be entered with the cancel signal just checked: there is no await, and
 * so no chance for a Ctrl+C to arrive, before the Provider is started.
 *
 * Closes nothing itself: `launch.owned` says what there is, and a returned exit
 * code tells the caller to roll back.
 *
 * @param plan - What to open
 * @param launch - The verified server; receives what was opened
 * @param endpoint - Where that server listens
 * @param signal - The cancel signal
 * @returns The published session, or the exit code to stop on
 */
async function publishSession(
  plan: RemoteSessionPlan,
  launch: RemoteLaunch,
  endpoint: Endpoint,
  signal: AbortSignal
): Promise<OpenedSession | ExitCode> {
  const { provider, remoteIngressPort } = plan;
  const { owned } = launch;

  // Only now, so that a slow start neither uses up the pairing window nor
  // leaves the plaintext token on disk while it waits. The server reads the
  // file when a pairing request arrives, not at startup.
  let pairing: CreatedPairing;
  try {
    pairing = createPairingHandoff({
      filePath: launch.pairingFilePath,
      ttlMs: plan.pairingTtlMs,
      sessionToken: plan.sessionToken,
    });
  } catch (error) {
    logger.error(`Could not write the pairing file: ${getErrorMessage(error)}`);
    return ExitCode.START_FAILED;
  }

  const recordOf = (handle: RemoteHandle, at: number): RemoteState => ({
    schemaVersion: REMOTE_STATE_SCHEMA_VERSION,
    provider: handle.provider,
    url: handle.url,
    startedAt: new Date(at).toISOString(),
    expiresAt: at + plan.expiresMs,
    pairing: { filePath: pairing.filePath, expiresAt: pairing.expiresAt },
    handle,
    server: {
      pid: launch.started?.pid ?? null,
      port: endpoint.port,
      remoteIngressPort: remoteIngressPort ?? null,
    },
    authScope: plan.authScope,
  });

  // Issue #5020: recorded before the session can outlive this process, not once
  // it is published. A kill in between would otherwise leave it reachable with
  // nothing `remote stop` could act on.
  const onOwned = (handle: RemoteHandle): void => {
    owned.handle = handle;
    const opening: RemoteState = { ...recordOf(handle, Date.now()), opening: true };
    try {
      owned.earlier = openRemoteState(opening);
    } catch (error) {
      owned.recordFailure = getErrorMessage(error);
      // Thrown on so that the Provider closes, or never opens, what it has.
      throw error;
    }
    owned.record = opening;
  };

  // The Provider is handed 127.0.0.1 explicitly; it never reads CM_BIND (§9.1).
  //
  // Issue #2489: in `remote-only` it is handed the SEPARATE loopback port
  // instead. That substitution is the whole mechanism — the Provider reaches
  // only the listener that always authenticates, and the port the user's own
  // browser and CLI dial is never published.
  let handle: RemoteHandle;
  try {
    handle = await provider.start({
      port: remoteIngressPort ?? endpoint.port,
      signal,
      onOwned,
    });
  } catch (error) {
    // The Provider has already tried to close it, so nobody else may.
    if (error instanceof ProviderStartError) owned.closed = error.closed;
    // A Ctrl+C in the terminal also reaches the Provider's own child, whose
    // failure can get here before the signal reaches the listener.
    await letPendingSignalsLand();

    const { recordFailure } = owned;
    if (recordFailure !== null) {
      tellSafely(() => logger.error(`Failed to record the remote session: ${recordFailure}`));
    } else if (!signal.aborted) {
      tellSafely(() =>
        logger.error(`Provider ${provider.id} failed to start: ${getErrorMessage(error)}`)
      );
      tellSafely(() =>
        logSecurityEvent({
          timestamp: new Date().toISOString(),
          command: 'remote',
          action: 'failure',
          details: `up: provider start failed (${provider.id})`,
        })
      );
    }
    return ExitCode.START_FAILED;
  }
  // Also for a Provider that never called `onOwned`: from here on there is a
  // session to close, whoever announced it.
  owned.handle = handle;
  if (signal.aborted) {
    return ExitCode.START_FAILED;
  }
  logger.success(`URL: ${handle.url}`);

  // Record the handle. Without it `remote stop` has no receipt, and §6.3-4
  // forbids guessing - so a session that cannot be recorded is rolled back
  // rather than left running with no way to prove what it created.
  const now = Date.now();
  const state = recordOf(handle, now);
  try {
    if (owned.record === null) {
      writeRemoteState(state);
    } else if (!completeRemoteState(owned.record, state)) {
      owned.changedByAnother = true;
      return ExitCode.START_FAILED;
    }
  } catch (error) {
    tellSafely(() =>
      logger.error(`Failed to record the remote session: ${getErrorMessage(error)}`)
    );
    return ExitCode.START_FAILED;
  }
  owned.record = state;

  // The last moment at which a Ctrl+C still cancels. Without the wait, one that
  // arrived during the synchronous work above would be lost.
  await letPendingSignalsLand();
  if (signal.aborted) {
    return ExitCode.START_FAILED;
  }
  return { state, pairingCode: pairing.code, serverUrl: launch.started?.url, openedAt: now };
}

/**
 * Close the session that is not going to be published, unless the Provider has
 * already tried, and give up its record once it is known to be closed.
 *
 * @param owned - What was opened; receives whether it is closed
 */
async function closeOwnSession(owned: OwnedSession): Promise<void> {
  if (owned.handle === null) return;
  if (owned.closed === null) {
    const { provider } = owned.handle;
    let result: CloseResult;
    try {
      result = await stopThroughProvider(owned.handle);
    } catch (error) {
      // Not confirmed, which is what the user is told at the end.
      result = { ok: false, error: getErrorMessage(error) };
    }
    owned.closed = result.ok;
    // Said here because the last line only tells that it failed, not why.
    tellSafely(() => reportStopOutcome(result.outcome));
    if (result.error !== undefined) {
      tellSafely(() => logger.error(`Failed to close the ${provider} session: ${result.error}`));
    }
  }
  if (owned.closed) giveUpOwnRecord(owned);
}

/**
 * Take back the record of a session that is known to be closed.
 *
 * The one it replaced comes back: that one may name a session that is still
 * reachable (Issue #5020).
 *
 * @param owned - What was recorded
 */
function giveUpOwnRecord({ record, earlier }: OwnedSession): void {
  // Never written, so whatever is on disk is not this session's.
  if (record === null) return;
  if (earlier === null) {
    removeOwnRemoteState(record);
    return;
  }
  try {
    restoreRemoteState(record, earlier);
  } catch (error) {
    const lost = parseRemoteState(earlier.toString('utf8'));
    const whose =
      lost === null
        ? 'the earlier session'
        : `the earlier ${lost.provider} session (${describeClue(lost.handle)})`;
    tellSafely(() =>
      logger.error(`Could not put back the record of ${whose}: ${getErrorMessage(error)}`)
    );
  }
}

/**
 * Say what became of the session, as the last thing before `up` gives up.
 *
 * Says nothing about a plain failure that was cleaned up: its reason has been
 * shown, and nothing is left to do.
 *
 * @param owned - What was opened and recorded
 * @param signal - The cancel signal
 */
function reportOwnSession(owned: OwnedSession, signal: AbortSignal): void {
  const { handle, record } = owned;
  if (handle === null) return;

  if (!owned.closed) {
    const recorded = record !== null && isRemoteStateOnDisk(record);
    logger.error(
      `Could not confirm that the ${handle.provider} session is closed; it may still be reachable. ` +
        (recorded
          ? 'Run "commandmate remote stop" before starting a server without authentication.'
          : 'It is not recorded, so "commandmate remote stop" cannot close it. ' +
            `Check ${describeClue(handle)} before starting a server without authentication.`)
    );
  } else if (owned.changedByAnother) {
    logger.error(
      'The session record was changed by another command, so this session was closed.'
    );
  } else if (signal.aborted) {
    logger.info('The remote session was closed.');
  }
}

/**
 * What a person needs to find a session that no record leads to.
 *
 * @param handle - The session
 * @returns The process or the configuration entries behind it
 */
function describeClue(handle: RemoteHandle): string {
  const clues = Object.entries(handle.owned.revert ?? {}).map(
    ([key, upstream]) => `${key} -> ${upstream}`
  );
  if (handle.owned.pid !== null) clues.unshift(`process ${handle.owned.pid}`);
  return clues.length > 0 ? clues.join(', ') : `the ${handle.provider} session`;
}

/**
 * Show the pairing link of a session that was just published.
 *
 * @param session - The published session
 * @param options - Parsed command options (for `--json`)
 */
function announceSession(session: OpenedSession, options: RemoteOptions): void {
  const { state } = session;
  const pairingUrl = buildPairingUrl(state.url, session.pairingCode);
  if (!options.json) {
    announcePairing(pairingUrl);
    logger.info(formatPairingExpiryLine(state.pairing.expiresAt, session.openedAt));
  }

  const publishedPort = state.server.remoteIngressPort ?? state.server.port;
  logSecurityEvent({
    timestamp: new Date().toISOString(),
    command: 'remote',
    action: 'success',
    // Neither the pairing code nor the token appears here (§5.2).
    details: `up: provider=${state.provider} port=${publishedPort} auth=${state.authScope}`,
  });

  if (options.json) {
    // NOT a pure-JSON stream, and saying so is better than implying otherwise:
    // `up` runs `runStart`, whose own progress lines go to stdout and which
    // this command does not reimplement. The object below is the LAST line of
    // stdout, so a machine caller reads that line rather than piping the whole
    // stream. `status` and `stop` print nothing else and pipe cleanly.
    console.log(
      JSON.stringify(
        {
          action: 'up',
          provider: state.provider,
          authScope: state.authScope ?? DEFAULT_REMOTE_AUTH_SCOPE,
          url: state.url,
          // The one-time display, in the form a machine caller can use. `status`
          // never emits this field - the code is shown by `up` or not at all.
          pairingUrl,
          expiresAt: new Date(state.expiresAt).toISOString(),
          pairing: { expiresAt: new Date(state.pairing.expiresAt).toISOString() },
          server: {
            pid: state.server.pid,
            port: state.server.port,
            url: session.serverUrl,
            remoteIngressPort: state.server.remoteIngressPort ?? null,
          },
        },
        null,
        2
      )
    );
  }
}

/**
 * Undo a half-finished `up`. The only place that does, called at most once.
 *
 * The outside door goes first: it is the only part another machine can reach,
 * and a kill during the rest must not leave it open (Issue #5020). The handoff
 * file follows unconditionally: it is the only plaintext copy of a token for a
 * server that is about to stop existing.
 *
 * No step here throws, so each one runs whatever became of the one before it.
 *
 * @param launch - What this invocation put in place
 * @param signal - The cancel signal
 */
async function rollback(launch: RemoteLaunch, signal: AbortSignal): Promise<void> {
  await closeOwnSession(launch.owned);
  consumePairingHandoff(launch.pairingFilePath);
  launch.restoreEnv();
  await stopStartedServer(launch);
  tellSafely(() => reportOwnSession(launch.owned, signal));
}

/**
 * Stop the server this invocation started, if it started one.
 *
 * Only when it is ours. `stop()` acts on whatever the PID file names, and during
 * a long wait another terminal may have stopped our server and started its own.
 *
 * @param launch - What this invocation put in place
 */
async function stopStartedServer({ daemonManager, started }: RemoteLaunch): Promise<void> {
  if (started === null) return;
  // Not decided by the exit code: a failure before the spawn has the same one.
  const spawned = started.ok || started.outcome !== undefined || started.pid !== undefined;
  if (!spawned) return;

  try {
    if (!(await mayStopRecordedServer(daemonManager, started.pid))) return;
    if (!(await daemonManager.stop())) {
      tellSafely(() =>
        logger.warn(
          'Could not confirm that the server that was just started has stopped. Check with "commandmate status".'
        )
      );
    }
  } catch (error) {
    tellSafely(() =>
      logger.warn(`Could not stop the server that was just started: ${getErrorMessage(error)}`)
    );
  }
}

/**
 * Whether `stop()` would act on the server this invocation started.
 *
 * With no running server on record the answer is yes: `stop()` then only clears
 * what ours left behind. Any doubt about a running one is a no.
 *
 * @param daemonManager - Manager for the main server's PID file
 * @param startedPid - PID `runStart` reported
 * @returns true when stopping cannot hit another server
 */
async function mayStopRecordedServer(
  daemonManager: DaemonManager,
  startedPid: number | undefined
): Promise<boolean> {
  let runningPid: number | undefined;
  try {
    const status = await daemonManager.getStatus();
    if (!status?.running) return true;
    runningPid = status.pid;
  } catch {
    // Falls through as an unknown PID.
  }

  if (runningPid === undefined || startedPid === undefined) {
    logger.warn(
      'Could not confirm which server is running, so it was left alone. Check with "commandmate status".'
    );
    return false;
  }
  if (runningPid !== startedPid) {
    logger.warn(
      `Another CommandMate server (PID: ${runningPid}) is running now, so it was left alone.`
    );
    return false;
  }
  return true;
}

/**
 * @param url - Public URL the Provider published
 * @param code - Plaintext pairing code
 * @returns The `/login#code=` URL the QR encodes
 */
export function buildPairingUrl(url: string, code: string): string {
  return `${url.replace(/\/+$/, '')}/login#code=${code}`;
}

/**
 * Print the QR, or the URL when no QR can be shown.
 *
 * `renderQrToTerminal` reports `fits: false` rather than emitting a symbol it
 * knows the terminal will soft-wrap, because a wrapped QR is unscannable. The
 * URL is printed as text ONLY in that case: it carries the pairing code, so
 * putting it in the scrollback of every successful run would leave a live
 * credential in the terminal history for no benefit.
 *
 * @param pairingUrl - The `/login#code=` URL
 */
function announcePairing(pairingUrl: string, alwaysShowUrl = false): void {
  const qr = formatQrForTerminal(pairingUrl, {
    columns: process.stdout.columns,
    color: process.stdout.isTTY === true,
  });

  logger.blank();
  if (qr === null) {
    logger.warn('This terminal is too narrow for a scannable QR code. Open this URL instead:');
    logger.info(`  ${pairingUrl}`);
  } else {
    console.log(qr);
    logger.info('Scan this with your phone. The code works once, and only until it expires.');
    // Issue #3127: an agent's chat pane folds long output and cuts the QR off,
    // so `remote pair` prints the link as text too.
    if (alwaysShowUrl) {
      logger.info('Or open this URL on the phone:');
      logger.info(`  ${pairingUrl}`);
    }
  }
  logger.blank();
}

/**
 * Decide what to report on the `Pairing:` line (§5.4).
 *
 * The absence of the handoff file IS the consumed flag (§7.2) - the route
 * unlinks it between verifying the code and setting the cookie - so absence is
 * reported as `consumed` rather than being guessed at from the clock.
 *
 * @param handoffPresent - Whether the handoff file still exists
 * @param pairingExpiresAt - Epoch ms the code dies at
 * @param now - Epoch ms, injectable for tests
 * @returns The state to display
 */
export function derivePairingState(
  handoffPresent: boolean,
  pairingExpiresAt: number,
  now: number = Date.now()
): PairingState {
  if (!handoffPresent) return 'consumed';
  return now > pairingExpiresAt ? 'expired' : 'unused';
}

/**
 * Format a millisecond delta the way `remote status` shows expiry.
 *
 * @param ms - Milliseconds remaining; zero or less reads as expired
 * @returns e.g. `in 6h 12m`, or `expired`
 */
export function formatRemaining(ms: number): string {
  if (ms <= 0) return 'expired';
  const minutes = Math.floor(ms / 60000);
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `in ${minutes}m`;
  return `in ${hours}h ${minutes % 60}m`;
}

/**
 * The human-facing pairing expiry line shared by `remote` and `remote pair`
 * (Issue #3156): local clock time, time left, and the single-use reminder, so
 * whoever hands the link on can say when it stops working.
 *
 * @param expiresAt - Epoch ms the pairing code dies at
 * @param now - Epoch ms, injectable for tests
 * @returns e.g. `Pairing expires: 14:16 (in 9m), works once (2026-10-04T05:16:00.000Z)`
 */
export function formatPairingExpiryLine(expiresAt: number, now: number = Date.now()): string {
  const d = new Date(expiresAt);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `Pairing expires: ${hhmm} (${formatRemaining(expiresAt - now)}), works once (${d.toISOString()})`;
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
 * @param jsonOnly - Whether stdout may hold nothing but one JSON answer
 * @returns Whether the Provider reverted cleanly, plus what it reported
 */
async function closeRemoteSession(state: RemoteState, jsonOnly = false): Promise<CloseResult> {
  // The plaintext token goes first, whatever happens to the Provider (§7.4).
  consumePairingHandoff(state.pairing.filePath);

  const closed = await stopThroughProvider(state.handle, state.provider, jsonOnly);
  if (closed.ok) {
    removeOwnRemoteState(state);
  }
  return closed;
}

/** How long a close may take before the user is told that it is being waited for. */
const CLOSE_NOTICE_DELAY_MS = 3_000;

/**
 * Hand one handle to the Provider that created it.
 *
 * @param handle - What to close
 * @param providerId - Which Provider, when a record names it separately
 * @param jsonOnly - Whether stdout may hold nothing but one JSON answer, so that
 *   a long wait has to pass unmentioned
 * @returns Whether the Provider reverted cleanly, plus what it reported
 */
async function stopThroughProvider(
  handle: RemoteHandle,
  providerId: RemoteProviderId = handle.provider,
  jsonOnly = false
): Promise<CloseResult> {
  const provider = createRemoteProviders().find((entry) => entry.id === providerId);
  if (provider === undefined) {
    return { ok: false, error: `Unknown provider in the state file: ${providerId}` };
  }

  let notice: ReturnType<typeof setTimeout> | undefined;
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

  try {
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
function reportStopOutcome(outcome: StopOutcome | undefined): void {
  for (const skipped of outcome?.skipped ?? []) {
    logger.info(`  Left alone (existed before this session): ${skipped}`);
  }
  for (const warning of outcome?.warnings ?? []) {
    logger.warn(`  ${warning}`);
  }
}

/**
 * Run the `status` flow (§5.4).
 *
 * This is also where `--expires` is enforced in Phase 1: `up` starts the server
 * as a daemon and returns, so no `remote` process survives to hold a timer.
 * §5.3 allows either, and "the expiry is judged when `remote status` runs" is
 * the half that works without a resident process. It closes the Provider only -
 * the server keeps running, because the local user is still using it.
 *
 * @param options - Parsed command options
 * @returns The exit code the caller should terminate with
 */
export async function runRemoteStatus(options: RemoteOptions): Promise<ExitCode> {
  const state = readRemoteState();
  const server = await new DaemonManager(getPidFilePath()).getStatus();
  const now = Date.now();

  if (state === null) {
    if (options.json) {
      console.log(JSON.stringify({ action: 'status', remote: null, server }, null, 2));
    } else {
      logger.info('Provider:        (none - no remote session recorded)');
      logger.info(`Server:          ${describeServer(server)}`);
    }
    return ExitCode.SUCCESS;
  }

  // Read first: closing an expired session deletes the handoff file, and its
  // absence is what `derivePairingState` reads as "consumed". Asking afterwards
  // would report every expired session as having been paired.
  const pairing = derivePairingState(
    existsSync(state.pairing.filePath),
    state.pairing.expiresAt,
    now
  );

  const expired = now > state.expiresAt;
  let closed: CloseResult | null = null;
  if (expired) {
    closed = await closeRemoteSession(state, options.json === true);
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          action: 'status',
          remote: {
            provider: state.provider,
            // Issue #2489: what `--auth` this session ran with. A record written
            // before #2489 has no such field and was, by construction, `all`.
            authScope: state.authScope ?? DEFAULT_REMOTE_AUTH_SCOPE,
            // Issue #5020: only on a session that was still being opened.
            ...(state.opening ? { opening: true } : {}),
            // The URL is public information; the pairing code and the token are
            // not, and neither appears here or anywhere else in `status` (§5.4).
            url: state.url === '' ? null : state.url,
            startedAt: state.startedAt,
            expiresAt: new Date(state.expiresAt).toISOString(),
            expired,
            closed: closed === null ? null : closed.ok,
            pairing: {
              state: pairing,
              expiresAt: new Date(state.pairing.expiresAt).toISOString(),
            },
            server: {
              port: state.server.port,
              remoteIngressPort: state.server.remoteIngressPort ?? null,
            },
          },
          server,
        },
        null,
        2
      )
    );
  } else {
    logger.info(`Provider:        ${state.provider}`);
    logger.info(`URL:             ${state.opening ? '(not published yet)' : state.url}`);
    logger.info(`Auth scope:      ${describeAuthScope(state)}`);
    logger.info(
      `Remote expires:  ${new Date(state.expiresAt).toISOString()} (${formatRemaining(state.expiresAt - now)})`
    );
    logger.info(`Pairing:         ${pairing}`);
    logger.info(`Server:          ${describeServer(server)}`);
    if (!expired) {
      logger.info(state.opening ? OPENING_SESSION_HINT : describePairingNextStep(pairing));
    }
  }

  if (closed !== null && !options.json) {
    if (closed.ok) {
      // A session that was never fully opened may have left no server behind.
      logger.info(
        'The remote session expired and its provider was closed.' +
          (state.opening ? '' : ' The server is still running.')
      );
    } else {
      logger.warn(`The remote session expired but could not be closed: ${closed.error ?? 'see below'}`);
      reportStopOutcome(closed.outcome);
      // With another session's record in its place, a retry would close that one.
      if (isRemoteStateOnDisk(state)) {
        logger.info('Run "commandmate remote stop" to try closing it again.');
      } else {
        logger.warn(describeUnrecordedSession(state.handle));
      }
    }
  }

  return ExitCode.SUCCESS;
}

/**
 * Render the `Auth scope:` line (Issue #2489).
 *
 * `remote-only` says where the exemption applies as well as that it exists: the
 * difference between the two ports is the entire security boundary, so a line
 * that named only the mode would leave the reader to guess which socket is
 * which.
 *
 * @param state - The recorded session
 * @returns The text after `Auth scope:`
 */
/**
 * One line telling the user how to get a pairing link from this state
 * (Issue #3127). `status` itself never prints a link or a code (§5.4).
 *
 * @param pairing - Derived pairing state
 * @returns The hint line
 */
function describePairingNextStep(pairing: PairingState): string {
  if (pairing === 'unused') {
    return 'Lost the QR code? "commandmate remote pair" shows a new pairing link for the same URL.';
  }
  return PAIRING_RESTART_HINT;
}

/**
 * Shown for a session that was still being opened (Issue #5020). It does not say
 * that opening failed: a `remote` in another terminal may still be waiting.
 */
const OPENING_SESSION_HINT =
  'This session was still being opened when it was recorded. If no "commandmate remote" is running, ' +
  'close it with "commandmate remote stop".';

/** What to do when no unused pairing code is left (Issue #3127). */
const PAIRING_RESTART_HINT =
  'To pair a device now, run "commandmate remote stop", then "commandmate remote" for a new QR code.';

/**
 * Printed with every re-issued link (Issue #3127). The link may stay behind in
 * an agent's chat history, so its limits are said next to it.
 */
export const PAIRING_LINK_NOTICE =
  'This link works once and expires at the time shown. Any earlier pairing link no longer works. ' +
  'When you are done with remote access, run "commandmate remote stop".';

/**
 * @param reason - Why no code was issued
 * @returns The pairing state to report for it
 */
function failureToPairingState(reason: PairingReissueFailure): PairingState | 'unavailable' {
  if (reason === 'consumed' || reason === 'expired') return reason;
  return 'unavailable';
}

/**
 * `remote pair`: show a new pairing link for the live session (Issue #3127).
 *
 * The plaintext code from `remote up` is never stored, so "show it again"
 * means minting a replacement and swapping its hash into the existing handoff
 * file (`reissuePairingCode`). The server, the Provider and the published URL
 * are left exactly as they are — no new way in is opened — and the session
 * token is never printed: the only secret in the output is the one-time code.
 *
 * Refused unless the code is still unused: a consumed code means a device
 * already holds the token, and an expired one closed its window on purpose.
 * Both are answered with the `remote stop` -> `remote` route instead.
 *
 * @param options - Parsed command options (`--json`)
 * @returns SUCCESS with a link, CONFIG_ERROR without one
 */
export async function runRemotePair(options: RemoteOptions): Promise<ExitCode> {
  const state = readRemoteState();
  const now = Date.now();

  const refuse = (
    pairing: PairingState | 'unavailable' | null,
    message: string,
    hint: string = PAIRING_RESTART_HINT
  ): ExitCode => {
    if (options.json) {
      console.log(
        JSON.stringify(
          { action: 'pair', pairingUrl: null, pairing: { state: pairing }, error: message, hint },
          null,
          2
        )
      );
    } else {
      logger.error(message);
      logger.info(hint);
    }
    logSecurityEvent({
      timestamp: new Date().toISOString(),
      command: 'remote',
      action: 'failure',
      details: `pair: not reissued (${pairing ?? 'no-remote-state'})`,
    });
    return ExitCode.CONFIG_ERROR;
  };

  if (state === null) {
    return refuse(null, 'No remote session is recorded, so there is no pairing to show.');
  }
  // Issue #5020: even when its URL is already known, nothing was published yet.
  // Another terminal may still be opening it, so a restart is not suggested.
  if (state.opening) {
    return refuse(
      'unavailable',
      'The remote session was not fully opened, so there is no pairing to show.',
      OPENING_SESSION_HINT
    );
  }
  if (now > state.expiresAt) {
    return refuse(null, 'The remote session has expired.');
  }

  const pairing = derivePairingState(existsSync(state.pairing.filePath), state.pairing.expiresAt, now);
  if (pairing !== 'unused') {
    return refuse(
      pairing,
      pairing === 'consumed'
        ? 'The pairing code has already been used.'
        : 'The pairing code has expired.'
    );
  }

  const reissued = reissuePairingCode(state.pairing.filePath, now);
  if (!reissued.ok) {
    return refuse(failureToPairingState(reissued.reason), `Could not issue a new pairing code (${reissued.reason}).`);
  }

  const pairingUrl = buildPairingUrl(state.url, reissued.code);
  const expiresAt = new Date(reissued.expiresAt).toISOString();

  logSecurityEvent({
    timestamp: new Date().toISOString(),
    command: 'remote',
    action: 'success',
    // Neither the pairing code nor the token appears here (§5.2).
    details: `pair: reissued provider=${state.provider}`,
  });

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          action: 'pair',
          url: state.url,
          pairingUrl,
          pairing: { state: 'unused', expiresAt },
          notice: PAIRING_LINK_NOTICE,
        },
        null,
        2
      )
    );
  } else {
    announcePairing(pairingUrl, true);
    logger.info(formatPairingExpiryLine(reissued.expiresAt, now));
    logger.info(PAIRING_LINK_NOTICE);
  }

  return ExitCode.SUCCESS;
}

function describeAuthScope(state: RemoteState): string {
  const scope = state.authScope ?? DEFAULT_REMOTE_AUTH_SCOPE;
  if (scope !== 'remote-only') {
    return 'all (every request needs the paired token)';
  }
  const ingress = state.server.remoteIngressPort;
  return (
    `remote-only (provider port ${ingress ?? 'unknown'} needs the paired token; ` +
    `http://${REMOTE_INGRESS_HOST}:${state.server.port} on this machine does not)`
  );
}

/**
 * @param server - Daemon status, or null when there is no PID file
 * @returns The `Server:` line
 */
function describeServer(server: Awaited<ReturnType<DaemonManager['getStatus']>>): string {
  if (server === null || !server.running) return 'stopped';
  return `running (pid ${server.pid}, ${server.url}, auth: ${server.auth ? 'on' : 'off'})`;
}

/**
 * Run the `stop` flow (§6.3-4).
 *
 * With no readable state file this exits SUCCESS having done nothing. That is
 * the point, not a shortcut: the alternative is inferring a Provider and tearing
 * down whatever configuration it currently holds, and for Tailscale Serve that
 * configuration can be the user's own, with no way to restore it. `stop.ts`
 * treats a stale PID file with the same restraint.
 *
 * @param options - Parsed command options
 * @returns The exit code the caller should terminate with
 */
export async function runRemoteStop(options: RemoteOptions): Promise<ExitCode> {
  const state = readRemoteState();

  if (state === null) {
    if (options.json) {
      console.log(
        JSON.stringify({ action: 'stop', cleaned: false, reason: 'no-remote-state' }, null, 2)
      );
    } else {
      logger.info('No remote session is recorded, so there is nothing to clean up.');
      logger.info('Nothing was changed: CommandMate only undoes what it recorded creating.');
    }
    return ExitCode.SUCCESS;
  }

  const closed = await closeRemoteSession(state, options.json === true);
  if (!options.json) {
    reportStopOutcome(closed.outcome);
  }

  logSecurityEvent({
    timestamp: new Date().toISOString(),
    command: 'remote',
    action: closed.ok ? 'success' : 'failure',
    details: `stop: provider=${state.provider} reverted=${closed.ok}`,
  });

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          action: 'stop',
          cleaned: closed.ok,
          provider: state.provider,
          skipped: closed.outcome?.skipped ?? [],
          warnings: closed.outcome?.warnings ?? [],
          error: closed.error ?? null,
        },
        null,
        2
      )
    );
  } else if (closed.ok) {
    // A session that was never fully opened may have left no server behind.
    logger.success(
      `Closed the ${state.provider} session.` +
        (state.opening ? '' : ' The CommandMate server is still running.')
    );
  } else {
    logger.error(`Failed to close the ${state.provider} session${closed.error ? `: ${closed.error}` : '.'}`);
    // With another session's record in its place, a retry would close that one,
    // and deleting the file would lose it.
    if (isRemoteStateOnDisk(state)) {
      logger.info('The state file was kept so "commandmate remote stop" can be retried.');
      logger.info(describeWayOut(state.handle));
    } else {
      logger.error(describeUnrecordedSession(state.handle));
    }
  }

  return closed.ok ? ExitCode.SUCCESS : ExitCode.STOP_FAILED;
}

/**
 * Dispatch one `remote` invocation and terminate.
 *
 * The exit-free `run*` functions above are what the tests drive and what a
 * future caller (a `quickstart --remote`, say) would compose, exactly as
 * `runStart` / `startCommand` are split (#1195).
 *
 * @param action - `up` (default), `status`, `stop` or `pair`
 * @param options - Parsed command options
 */
export async function remoteCommand(
  action: string | undefined,
  options: RemoteOptions
): Promise<void> {
  let exitCode: ExitCode;

  try {
    switch (action ?? 'up') {
      case 'up':
        exitCode = await runRemoteUp(options);
        break;
      case 'status':
        exitCode = await runRemoteStatus(options);
        break;
      case 'stop':
        exitCode = await runRemoteStop(options);
        break;
      case 'pair':
        exitCode = await runRemotePair(options);
        break;
      default:
        logger.error(`Unknown action '${action}'. Valid actions: up, status, stop, pair.`);
        exitCode = ExitCode.CONFIG_ERROR;
    }
  } catch (error) {
    logger.error(`remote failed: ${getErrorMessage(error)}`);
    logSecurityEvent({
      timestamp: new Date().toISOString(),
      command: 'remote',
      action: 'failure',
      details: `unexpected: ${getErrorMessage(error)}`,
    });
    exitCode = ExitCode.UNEXPECTED_ERROR;
  }

  process.exit(exitCode);
}

/**
 * Create the remote command.
 * [DR1-08] Factory pattern for addCommand() registration, as `createSyncCommand()`
 * and `createInstancesCommand()` do. `instances`' shape is followed too - a
 * default action with the verb as an optional positional - the only difference
 * being that the default here is `up` rather than a listing.
 *
 * @returns The configured commander command
 */
export function createRemoteCommand(): Command {
  const cmd = new Command('remote');
  cmd
    .description('Expose this server to your phone over a provider tunnel and pair it with a QR code')
    .argument('[action]', 'up (default), status, stop, or pair (show a new pairing link)')
    .option('--provider <name>', 'Force a provider instead of choosing one (tailscale or cloudflare)')
    .option('--expires <duration>', `Remote session TTL, 1h-30d (default: ${DEFAULT_REMOTE_EXPIRES})`)
    .option(
      '--pairing-expires <duration>',
      `Pairing code TTL, 1m-24h (default: ${DEFAULT_PAIRING_EXPIRES})`
    )
    .option('-p, --port <number>', 'Port for the server to expose', parseInt)
    .option('--yes', 'Approve creating a public tunnel without prompting (required when non-interactive)')
    .option(
      '--auth <scope>',
      `How far authentication reaches: all or remote-only (default: ${DEFAULT_REMOTE_AUTH_SCOPE})`
    )
    .option('--json', 'JSON output')
    // Deliberately absent: --token (remote mints its own; see the file header)
    // and every --auto-yes flag (§5.5).
    .action(async (action: string | undefined, options: RemoteOptions) => {
      await remoteCommand(action, options);
    });
  return cmd;
}
