/**
 * Start Command
 * Issue #96: npm install CLI support
 * Issue #125: Use getEnvPath and getPidFilePath for correct path resolution
 * Issue #136: Add --issue and --auto-port flags for worktree support
 * Issue #331: Add --auth, --auth-expire, --https, --cert, --key, --allow-http flags
 * Start CommandMate server
 */

import { existsSync } from 'fs';
import { spawn } from 'child_process';
import { config as dotenvConfig } from 'dotenv';
import { StartOptions, ExitCode, getErrorMessage } from '../types';
import { CLILogger } from '../utils/logger';
import { DaemonManager } from '../utils/daemon';
import { logSecurityEvent } from '../utils/security-logger';
import { getPackageRoot, getServerLogPath } from '../utils/paths';
import { getEnvPath, getPidFilePath } from '../utils/env-setup';
import { REVERSE_PROXY_WARNING } from '../config/security-messages';
import { validateIssueNoResult } from '../utils/input-validators';
import { PortAllocator } from '../utils/port-allocator';
import { DbPathResolver } from '../utils/resource-resolvers';
import { ExposureRefusedError, clearExposure, loadRemoteProviders } from '../utils/remote-session';
import { RemoteTestPathError } from '../utils/remote-state';
import { reportStartFailure, waitForStartOutcome, type StartOutcome } from '../utils/start-outcome';
import { generateToken, hashToken, parseDuration } from '../../lib/security/auth';

const logger = new CLILogger();

/**
 * Display the generated authentication token to the user.
 * Called once after server start; the token is not persisted and cannot be retrieved later.
 *
 * @param token - The plaintext authentication token to display
 */
function displayAuthToken(token: string): void {
  logger.info('');
  logger.info('Authentication token (save this - it will not be shown again):');
  logger.info(`  ${token}`);
  logger.info('');
}

/** HTTPS certificate warning when --auth is used without --cert/--key */
const HTTPS_WARNING = `
\x1b[1m\x1b[33mWARNING: Authentication enabled without HTTPS\x1b[0m

Token will be transmitted in plain text over HTTP.
For secure authentication, use HTTPS with a TLS certificate.

\x1b[1mQuick setup with mkcert:\x1b[0m
  brew install mkcert     # macOS
  mkcert -install
  mkcert localhost

  commandmate start --auth --cert ./localhost.pem --key ./localhost-key.pem

Use --allow-http to suppress this warning.
`;

/**
 * Result of a start run
 * Issue #1195: allows callers to chain start with follow-up steps without exiting
 */
export interface StartResult {
  ok: boolean;
  exitCode: ExitCode;
  url?: string;
  pid?: number;
  /** Foreground mode exits from the child 'close' handler, so the caller must not exit */
  foreground?: boolean;
  /**
   * Set only after a daemon child was spawned and watched. A failure with neither
   * `outcome` nor `pid` means nothing was spawned.
   */
  outcome?: StartOutcome;
  /**
   * Nothing was spawned, because the server would have been reachable from outside
   * without a token (Issue #5021). Lets `remote` say that the server it stopped for
   * this is still down.
   */
  exposureRefused?: true;
}

/** Optional behavior of a start run, passed as the second argument of runStart. */
export interface StartWaitOptions {
  /** Cancels the start: nothing is spawned, or the wait for the spawned server ends */
  signal?: AbortSignal;
  /**
   * true: the caller stops the server unless it opens (remote), so do not say it keeps
   * running or how to check on it later
   */
  callerStops?: boolean;
}

/**
 * Report a start that was refused because of a session left open (Issue #5021).
 *
 * @param error - The refusal
 * @param prefix - What the caller puts before every failure of its own
 */
function reportExposureRefused(error: ExposureRefusedError, prefix = ''): StartResult {
  logger.error(`${prefix}${error.message}`);
  for (const step of error.nextSteps) {
    logger.info(step);
  }

  logSecurityEvent({
    timestamp: new Date().toISOString(),
    command: 'start',
    action: 'failure',
    // Not the message: it can name the published address.
    details: `start refused: ${error.summary}`,
  });

  return { ok: false, exitCode: ExitCode.START_FAILED, exposureRefused: true };
}

/**
 * Run start without terminating the process (daemon mode returns a result)
 * Issue #1195: extracted from startCommand so the quickstart flow can chain commands
 * Issue #125: Use getEnvPath and getPidFilePath for correct path resolution
 * Issue #136: Support --issue and --auto-port flags for worktree servers
 * Issue #331: Support --auth, --auth-expire, --https, --cert, --key, --allow-http
 */
export async function runStart(
  options: StartOptions,
  waitOptions: StartWaitOptions = {}
): Promise<StartResult> {
  // Lets the outer catch tell the caller that there is a server to clean up.
  let spawnedPid: number | undefined;

  try {
    // Issue #136: Validate issue number if provided
    if (options.issue !== undefined) {
      const validation = validateIssueNoResult(options.issue);
      if (!validation.valid) {
        logger.error(`Invalid issue number: ${validation.error}`);
        return { ok: false, exitCode: ExitCode.START_FAILED };
      }
    }

    // Issue #331: Validate auth-expire format before proceeding
    if (options.authExpire) {
      try {
        parseDuration(options.authExpire);
      } catch (error) {
        logger.error(`Invalid --auth-expire value: ${getErrorMessage(error)}`);
        return { ok: false, exitCode: ExitCode.CONFIG_ERROR };
      }
    }

    // Issue #125: Check for .env file at correct location
    // Issue #136: Use issue number for worktree-specific paths
    const envPath = getEnvPath(options.issue);
    const pidFilePath = getPidFilePath(options.issue);

    // Issue #136: Worktree-specific server label
    const serverLabel = options.issue !== undefined
      ? `Issue #${options.issue} server`
      : 'Main server';

    // Issue #136: For worktree servers, main .env must exist but worktree-specific .env is optional
    const mainEnvPath = getEnvPath();
    if (!existsSync(mainEnvPath)) {
      logger.error(`.env file not found at ${mainEnvPath}`);
      logger.info('Run "commandmate init" to create a configuration file');
      return { ok: false, exitCode: ExitCode.CONFIG_ERROR };
    }

    // Issue #3731: --daemon appends the server's stdout/stderr to <configDir>/logs/server[-N].log
    const daemonManager = new DaemonManager(pidFilePath, undefined, () => getServerLogPath(options.issue));

    // Issue #136: Handle auto-port allocation for worktree servers
    let port = options.port;
    if (options.autoPort && options.issue !== undefined) {
      const portAllocator = PortAllocator.getInstance();
      port = portAllocator.allocate(options.issue);
      logger.info(`Auto-allocated port ${port} for Issue #${options.issue}`);
    }

    // Issue #136: Set worktree-specific DB path
    let dbPath: string | undefined;
    if (options.issue !== undefined) {
      const dbResolver = new DbPathResolver();
      dbPath = dbResolver.resolve(options.issue);
      logger.info(`Using database: ${dbPath}`);
    }

    // Issue #331: Generate token and hash if --auth is enabled
    let authTokenHash: string | undefined;
    let authToken: string | undefined;
    if (options.auth) {
      authToken = generateToken();
      authTokenHash = hashToken(authToken);
    }

    // Issue #331: Validate --cert/--key must be specified together
    if ((options.cert && !options.key) || (!options.cert && options.key)) {
      logger.error('--cert and --key must be specified together');
      return { ok: false, exitCode: ExitCode.CONFIG_ERROR };
    }

    // Issue #331: Determine protocol (matches server.ts: cert+key → always HTTPS)
    const hasCert = !!(options.cert && options.key);
    const protocol = hasCert ? 'https' : 'http';

    // Issue #331: HTTPS certificate validation
    if (hasCert) {
      if (!existsSync(options.cert!)) {
        logger.error(`Certificate file not found: ${options.cert}`);
        return { ok: false, exitCode: ExitCode.CONFIG_ERROR };
      }
      if (!existsSync(options.key!)) {
        logger.error(`Key file not found: ${options.key}`);
        return { ok: false, exitCode: ExitCode.CONFIG_ERROR };
      }
    }

    // Issue #331: Warn about --auth without HTTPS
    if (options.auth && !hasCert && !options.allowHttp) {
      console.log(HTTPS_WARNING);
    }

    // Load .env to check for legacy CM_AUTH_TOKEN
    const mainEnvResult = dotenvConfig({ path: mainEnvPath });
    let envResult = mainEnvResult;

    if (options.issue !== undefined && existsSync(envPath) && envPath !== mainEnvPath) {
      envResult = dotenvConfig({ path: envPath, override: true });
    }

    // Issue #331: Warn about legacy CM_AUTH_TOKEN
    const allEnvParsed = {
      ...(mainEnvResult.parsed || {}),
      ...(envResult.parsed || {}),
    };
    if (allEnvParsed.CM_AUTH_TOKEN) {
      logger.warn('CM_AUTH_TOKEN found in .env file. This is no longer used.');
      logger.warn('Use "commandmate start --auth" instead. The token is now generated automatically.');
    }

    if (mainEnvResult.error) {
      logger.warn(`Failed to load .env file at ${mainEnvPath}: ${mainEnvResult.error.message}`);
      logger.info('Continuing with existing environment variables');
    }

    // Daemon mode
    if (options.daemon) {
      // Check if already running
      if (await daemonManager.isRunning()) {
        const status = await daemonManager.getStatus();
        logger.error(`${serverLabel} is already running (PID: ${status?.pid})`);
        return { ok: false, exitCode: ExitCode.START_FAILED };
      }

      logger.info(`Starting ${serverLabel} in background...`);

      // Mark the daemon child as launched via the CommandMate CLI so the server
      // can surface the appropriate command name (e.g. in the assistant context).
      process.env.CM_LAUNCHED_BY = 'commandmate-cli';

      // Issue #331: Set auth environment variables in process.env so daemon.ts can forward them
      // to the child process. daemon.ts reads process.env[key] to build the child env object.
      if (authTokenHash) {
        process.env.CM_AUTH_TOKEN_HASH = authTokenHash;
      }
      if (options.authExpire) {
        process.env.CM_AUTH_EXPIRE = options.authExpire;
      }
      if (options.cert) {
        process.env.CM_HTTPS_CERT = options.cert;
      }
      if (options.key) {
        process.env.CM_HTTPS_KEY = options.key;
      }
      if (options.allowHttp) {
        process.env.CM_ALLOW_HTTP = '1';
      }
      // Issue #332: Set IP restriction env vars for daemon mode
      if (options.allowedIps) {
        process.env.CM_ALLOWED_IPS = options.allowedIps;
      }
      if (options.trustProxy) {
        process.env.CM_TRUST_PROXY = 'true';
      }

      if (waitOptions.signal?.aborted) {
        return { ok: false, exitCode: ExitCode.START_FAILED };
      }

      const startCalledAt = Date.now();
      let pid: number;
      try {
        pid = await daemonManager.start({
          dev: options.dev,
          port: port,
          // Issue #136: Pass DB path for worktree servers
          dbPath: dbPath,
          // Issue #331: Pass auth and HTTPS options
          auth: options.auth,
          authExpire: options.authExpire,
          cert: options.cert,
          key: options.key,
          allowHttp: options.allowHttp,
        });
      } catch (error) {
        if (error instanceof RemoteTestPathError) throw error;
        if (error instanceof ExposureRefusedError) {
          return reportExposureRefused(error, 'Failed to start daemon: ');
        }

        const message = getErrorMessage(error);
        logger.error(`Failed to start daemon: ${message}`);

        logSecurityEvent({
          timestamp: new Date().toISOString(),
          command: 'start',
          action: 'failure',
          details: message,
        });

        return { ok: false, exitCode: ExitCode.START_FAILED };
      }
      spawnedPid = pid;

      // dotenv never overrides a pre-existing process.env, but daemon.ts hands the child
      // {...process.env, ...parsed}. Resolve with the same precedence or the reported URL
      // points at whatever CM_PORT the shell exported instead of the port the server is on.
      const effectiveEnv = {
        ...process.env,
        ...(mainEnvResult.parsed || {}),
        ...(envResult.parsed || {}),
      };
      const actualPort = port || parseInt(effectiveEnv.CM_PORT || '3000', 10);
      const bind = effectiveEnv.CM_BIND || '127.0.0.1';
      const url = `${protocol}://${bind === '0.0.0.0' ? '127.0.0.1' : bind}:${actualPort}`;

      const reportListeningSuccess = (): void => {
        logger.success(`${serverLabel} started in background (PID: ${pid})`);
        logger.info(`URL: ${url}`);

        // Issue #331: Show token to user (shown once, not persisted)
        if (authToken) {
          displayAuthToken(authToken);
        }

        logSecurityEvent({
          timestamp: new Date().toISOString(),
          command: 'start',
          action: 'success',
          details: `Daemon started (PID: ${pid})${options.issue !== undefined ? ` (Issue #${options.issue})` : ''}${options.auth ? ' [auth enabled]' : ''}`,
        });
      };

      // Wait for the listening check from the same env layering daemon.ts gives the child:
      // process.env, then the main .env, then --port.
      const waitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...(mainEnvResult.parsed || {}),
      };
      if (port) {
        waitEnv.CM_PORT = String(port);
      }
      const rawWaitPort =
        waitEnv.CM_PORT !== undefined ? waitEnv.CM_PORT : waitEnv.MCBD_PORT;
      const rawWaitBind =
        waitEnv.CM_BIND !== undefined ? waitEnv.CM_BIND : waitEnv.MCBD_BIND;
      const waitPort = parseInt(rawWaitPort || '3000', 10);
      const waitBind = rawWaitBind || '127.0.0.1';
      const waitHost = waitBind === '0.0.0.0' ? '127.0.0.1' : waitBind;

      const outcome = await waitForStartOutcome({
        host: waitHost,
        port: waitPort,
        pid,
        serverLabel,
        getLogPath: () => getServerLogPath(options.issue),
        isRunning: () => daemonManager.isRunning(),
        signal: waitOptions.signal,
        callerStops: waitOptions.callerStops,
      });

      if (outcome === 'listening') {
        reportListeningSuccess();
        return { ok: true, exitCode: ExitCode.SUCCESS, url, pid, outcome };
      }

      if (outcome === 'aborted') {
        logSecurityEvent({
          timestamp: new Date().toISOString(),
          command: 'start',
          action: 'failure',
          details: `Daemon start cancelled (PID: ${pid})`,
        });
        return { ok: false, exitCode: ExitCode.START_FAILED, url, pid, outcome };
      }

      const logPath = getServerLogPath(options.issue);

      if (outcome === 'exited') {
        reportStartFailure({
          serverLabel,
          pid,
          logPath,
          startCalledAt,
        });
        logSecurityEvent({
          timestamp: new Date().toISOString(),
          command: 'start',
          action: 'failure',
          details: `Daemon exited before listening (PID: ${pid})${options.issue !== undefined ? ` (Issue #${options.issue})` : ''}${options.auth ? ' [auth enabled]' : ''}`,
        });
        return { ok: false, exitCode: ExitCode.START_FAILED, url, pid, outcome };
      }

      if (!waitOptions.callerStops) {
        logger.warn(
          `${serverLabel} is still starting (PID: ${pid}). It has NOT been confirmed to be usable yet.`
        );
        logger.info(`URL: ${url}`);
        logger.info(`Server log: ${logPath}`);
        logger.info('Check the server with "commandmate status".');
      }
      if (authToken) {
        displayAuthToken(authToken);
      }
      logSecurityEvent({
        timestamp: new Date().toISOString(),
        command: 'start',
        action: 'warning',
        details: `Daemon still starting (PID: ${pid})${options.issue !== undefined ? ` (Issue #${options.issue})` : ''}${options.auth ? ' [auth enabled]' : ''}`,
      });
      return { ok: true, exitCode: ExitCode.SUCCESS, url, pid, outcome };
    }

    // Foreground mode (default)
    const npmScript = options.dev ? 'dev' : 'start';
    logger.info(`Starting ${serverLabel} in foreground (${options.dev ? 'development' : 'production'} mode)...`);

    // Build environment by merging process.env with .env values
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(mainEnvResult.parsed || {}),
      ...(envResult.parsed || {}),
      CM_LAUNCHED_BY: 'commandmate-cli',
    };

    // Command line options override .env values
    if (port) {
      env.CM_PORT = String(port);
    }

    // Issue #136: Set DB path for worktree servers
    if (dbPath) {
      env.CM_DB_PATH = dbPath;
    }

    // Issue #331: Set auth environment variables
    if (authTokenHash) {
      env.CM_AUTH_TOKEN_HASH = authTokenHash;
    }
    if (options.authExpire) {
      env.CM_AUTH_EXPIRE = options.authExpire;
    }
    if (options.cert) {
      env.CM_HTTPS_CERT = options.cert;
    }
    if (options.key) {
      env.CM_HTTPS_KEY = options.key;
    }
    if (options.allowHttp) {
      env.CM_ALLOW_HTTP = '1';
    }
    // Issue #332: Set IP restriction env vars for foreground mode
    if (options.allowedIps) {
      env.CM_ALLOWED_IPS = options.allowedIps;
    }
    if (options.trustProxy) {
      env.CM_TRUST_PROXY = 'true';
    }

    // Issue #5021: judged by the very environment the child gets, with no other
    // wait between this and the spawn.
    await clearExposure({ command: 'start', env, listProviders: loadRemoteProviders });

    // Issue #179: Security warning for external access - recommend reverse proxy
    const bindAddress = env.CM_BIND || '127.0.0.1';

    // Issue #332: Suppress warning when --allowed-ips is set (IP restriction provides access control)
    if (bindAddress === '0.0.0.0' && !options.auth && !options.allowedIps) {
      console.log(REVERSE_PROXY_WARNING);
    }

    // Issue #331: Show token to user (foreground mode, shown once, not persisted)
    if (authToken) {
      displayAuthToken(authToken);
    }

    // Use package installation directory, not current working directory
    const packageRoot = getPackageRoot();

    const child = spawn('npm', ['run', npmScript], {
      cwd: packageRoot,
      env,
      stdio: 'inherit',
    });

    child.on('error', (err) => {
      logger.error(`Failed to start server: ${err.message}`);

      logSecurityEvent({
        timestamp: new Date().toISOString(),
        command: 'start',
        action: 'failure',
        details: err.message,
      });

      process.exit(ExitCode.START_FAILED);
    });

    child.on('close', (code) => {
      const exitCode = code ?? 0;

      logSecurityEvent({
        timestamp: new Date().toISOString(),
        command: 'start',
        action: exitCode === 0 ? 'success' : 'failure',
        details: `Server exited with code ${exitCode}`,
      });

      process.exit(exitCode);
    });

    return { ok: true, exitCode: ExitCode.SUCCESS, foreground: true };
  } catch (error) {
    if (error instanceof RemoteTestPathError) throw error;
    if (error instanceof ExposureRefusedError) return reportExposureRefused(error);

    const message = getErrorMessage(error);
    logger.error(`Start failed: ${message}`);

    logSecurityEvent({
      timestamp: new Date().toISOString(),
      command: 'start',
      action: 'failure',
      details: message,
    });

    return {
      ok: false,
      exitCode: ExitCode.UNEXPECTED_ERROR,
      ...(spawnedPid !== undefined ? { pid: spawnedPid } : {}),
    };
  }
}

/**
 * Execute start command
 */
export async function startCommand(options: StartOptions): Promise<void> {
  const result = await runStart(options);

  // Foreground mode stays attached to the child process and exits from its handlers
  if (result.foreground) {
    return;
  }

  process.exit(result.exitCode);
}
