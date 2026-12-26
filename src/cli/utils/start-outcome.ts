/**
 * Startup outcome watching and failure log reporting for daemon starts.
 * Issue #5002
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
} from 'fs';
import { CLILogger } from './logger';
import { waitForServer } from './server-ready';

const logger = new CLILogger();

export type StartOutcome = 'listening' | 'exited' | 'starting';

export const START_OUTCOME_TIMEOUT_MS = 5 * 60 * 1000;
const WAIT_STEP_TIMEOUT_MS = 1000;
const MIN_LIVENESS_INTERVAL_MS = 1000;
const FIRST_NOTICE_DELAY_MS = 10_000;
const NOTICE_INTERVAL_MS = 60_000;
const LOG_TAIL_BYTES = 256 * 1024;
const LOG_REASON_MAX_LINES = 20;
const LOG_REASON_MAX_LINE_LENGTH = 500;
// eslint-disable-next-line no-control-regex -- control characters are what the log reason strips
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/g;

export interface StillStartingNoticeOptions {
  serverLabel: string;
  pid: number;
  logPath: string;
  /** Defaults to true; update passes false. */
  includeCtrlC?: boolean;
}

/** Write one "still starting" notice; never includes the final verdict wording. */
export function logStillStartingNotice(options: StillStartingNoticeOptions): void {
  const footer =
    options.includeCtrlC === false
      ? ''
      : ' Press Ctrl+C to stop waiting; the server keeps running.';
  logger.info(
    `${options.serverLabel} is still starting (PID: ${options.pid}). Server log: ${options.logPath}.${footer}`
  );
}

/**
 * Schedule the periodic waiting notices (10 seconds, then every 60 seconds).
 * Returns a stop function that clears any pending timer.
 */
export function scheduleStillStartingNotices(
  startedAt: number,
  options: StillStartingNoticeOptions
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      if (stopped) return;
      logStillStartingNotice(options);
      schedule(NOTICE_INTERVAL_MS);
    }, delayMs);
  };

  schedule(Math.max(0, startedAt + FIRST_NOTICE_DELAY_MS - Date.now()));

  return () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

export interface WaitForStartOutcomeOptions {
  host: string;
  port: number;
  pid: number;
  serverLabel: string;
  getLogPath: () => string;
  isRunning: () => boolean | Promise<boolean>;
}

/**
 * Watch a freshly spawned server until it listens, exits, or reaches the cap.
 * One round waits up to one second for the listener, then checks liveness once.
 */
export async function waitForStartOutcome(
  options: WaitForStartOutcomeOptions
): Promise<StartOutcome> {
  const startedAt = Date.now();
  let nextNoticeAt = startedAt + FIRST_NOTICE_DELAY_MS;
  let lastLivenessCheckAt: number | null = null;

  for (;;) {
    const listening = await waitForServer(options.host, options.port, {
      timeoutMs: WAIT_STEP_TIMEOUT_MS,
    });

    if (!listening && lastLivenessCheckAt !== null) {
      const remaining = MIN_LIVENESS_INTERVAL_MS - (Date.now() - lastLivenessCheckAt);
      if (remaining > 0) {
        await delay(remaining);
      }
    }

    const running = await options.isRunning();
    lastLivenessCheckAt = Date.now();

    if (listening) {
      return running ? 'listening' : 'exited';
    }
    if (!running) {
      return 'exited';
    }

    const now = Date.now();
    if (now - startedAt >= START_OUTCOME_TIMEOUT_MS) {
      return 'starting';
    }

    while (now >= nextNoticeAt) {
      logStillStartingNotice({
        serverLabel: options.serverLabel,
        pid: options.pid,
        logPath: options.getLogPath(),
      });
      nextNoticeAt += NOTICE_INTERVAL_MS;
    }
  }
}

export interface StartFailureReportOptions {
  serverLabel: string;
  pid: number;
  logPath: string;
  startCalledAt: number;
}

/** Report a server that ended before listening: failure line plus the log reason. */
export function reportStartFailure(options: StartFailureReportOptions): void {
  logger.error(`${options.serverLabel} failed to start (PID: ${options.pid}).`);
  reportStartLogReason(options.logPath, options.startCalledAt);
}

/**
 * Print the log reason for this start: the last 20 lines after the separator
 * that is at or after startCalledAt. Never throws.
 */
export function reportStartLogReason(logPath: string, startCalledAt: number): void {
  const logTail = readLogTail(logPath);
  if (logTail === null) {
    logger.info(`The log of this start was not found: ${logPath}`);
    return;
  }

  const lines = logTail.split('\n');
  let separatorIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^=== (\S+) commandmate start --daemon\b.*===\s*$/.exec(
      lines[index].trimEnd()
    );
    if (!match) continue;
    const timestamp = Date.parse(match[1]);
    if (!Number.isNaN(timestamp) && timestamp >= startCalledAt) {
      separatorIndex = index;
    }
  }

  if (separatorIndex === -1) {
    logger.info(`The log of this start was not found: ${logPath}`);
    return;
  }

  const afterSeparator = lines.slice(separatorIndex + 1);
  while (afterSeparator.length > 0 && afterSeparator[afterSeparator.length - 1] === '') {
    afterSeparator.pop();
  }

  if (afterSeparator.every((line) => line.trim() === '')) {
    logger.info(`The server wrote nothing to its log: ${logPath}`);
    return;
  }

  logger.info(`Last lines of ${logPath}:`);
  for (const rawLine of afterSeparator.slice(-LOG_REASON_MAX_LINES)) {
    const cleaned = rawLine.replace(CONTROL_CHARACTERS, '');
    logger.info(cleaned.slice(0, LOG_REASON_MAX_LINE_LENGTH));
  }
}

function readLogTail(logPath: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(logPath, fsConstants.O_RDONLY);
    const size = fstatSync(fd).size;
    if (size <= 0) return '';
    const readSize = Math.min(size, LOG_TAIL_BYTES);
    const start = size - readSize;
    const buffer = Buffer.alloc(readSize);
    let total = 0;
    while (total < readSize) {
      const bytesRead = readSync(fd, buffer, total, readSize - total, start + total);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    return buffer.subarray(0, total).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
