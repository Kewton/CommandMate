/**
 * Stop Command Tests
 * Tests for commandmate stop command
 * Issue #125: Updated to test getPidFilePath usage
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';

vi.mock('fs');
vi.mock('dotenv', () => ({ config: vi.fn(() => ({ parsed: {} })) }));
vi.mock('../../../../src/cli/utils/security-logger');
// Issue #3087: DaemonManager probes the port before start and after stop; keep it off the
// real network so a server on this machine's 3000 cannot decide the outcome.
vi.mock('../../../../src/cli/utils/server-ready', () => ({
  isPortInUse: vi.fn(async () => false),
  waitForServer: vi.fn(async () => true),
}));
// Issue #3087: /proc and lsof inspection is platform-dependent and reads through the mocked fs;
// default to "nothing known" so these suites behave the same on macOS and Linux CI.
vi.mock('../../../../src/cli/utils/process-inspect', () => ({
  isZombieProcess: vi.fn(() => false),
  listProcessGroupStates: vi.fn(() => null),
  isExitedState: (state: string) => state === 'Z' || state === 'X',
  describeListeners: vi.fn(() => null),
}));
// stop.ts reads the PID via getStatus(), which resolves the server URL from .env (Issue #1266)
vi.mock('../../../../src/cli/utils/env-setup', () => ({
  getPidFilePath: vi.fn(() => '/mock/home/.commandmate/.commandmate.pid'),
  getEnvPath: vi.fn(() => '/mock/home/.commandmate/.env'),
}));
// Issue #5021: a stop looks for sessions `commandmate remote` left open. None here: the mocked
// fs would answer with something no record looks like.
vi.mock('../../../../src/cli/utils/remote-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/cli/utils/remote-state')>()),
  inspectRemoteRecords: () => [],
}));

// Import after mocking
import { stopCommand } from '../../../../src/cli/commands/stop';
import { ExitCode } from '../../../../src/cli/types';
import { getPidFilePath } from '../../../../src/cli/utils/env-setup';
import { isPortInUse } from '../../../../src/cli/utils/server-ready';
import { describeListeners } from '../../../../src/cli/utils/process-inspect';

describe('stopCommand', () => {
  let mockExit: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockExit = vi.fn();
    vi.spyOn(process, 'exit').mockImplementation(mockExit as unknown as typeof process.exit);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('PID file path resolution (Issue #125)', () => {
    it('should use getPidFilePath for PID file path resolution', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      await stopCommand({});

      expect(getPidFilePath).toHaveBeenCalled();
    });
  });

  describe('unrecorded listener on the configured port (Issue #3087)', () => {
    afterEach(() => {
      vi.mocked(isPortInUse).mockResolvedValue(false);
      vi.mocked(describeListeners).mockReturnValue(null);
    });

    it('does not say "stopped" when no PID file exists but the port still answers, and kills nothing', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(isPortInUse).mockResolvedValue(true);
      vi.mocked(describeListeners).mockReturnValue('PID 875 (node dist/server/server.js)');
      const killSpy = vi.spyOn(process, 'kill');
      const logSpy = vi.mocked(console.log);

      await stopCommand({});

      expect(mockExit).toHaveBeenCalledWith(ExitCode.STOP_FAILED);
      expect(isPortInUse).toHaveBeenCalledWith('127.0.0.1', 3000);
      expect(killSpy).not.toHaveBeenCalled();
      const printed = [...logSpy.mock.calls, ...vi.mocked(console.error).mock.calls].flat().join('\n');
      expect(printed).toContain('PID 875');
      expect(printed).not.toContain('Status: Stopped');
    });

    it('exits SUCCESS with "Status: Stopped" when the port is free', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(isPortInUse).mockResolvedValue(false);

      await stopCommand({});

      expect(mockExit).toHaveBeenCalledWith(ExitCode.SUCCESS);
    });

    it('does not probe the main port for a worktree server (--issue)', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(isPortInUse).mockResolvedValue(true);

      await stopCommand({ issue: 135 });

      expect(mockExit).toHaveBeenCalledWith(ExitCode.SUCCESS);
    });
  });

  describe('when not running', () => {
    it('should exit with SUCCESS when not running', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      await stopCommand({});

      expect(mockExit).toHaveBeenCalledWith(ExitCode.SUCCESS);
    });

    it('should clean up stale PID and exit SUCCESS', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('12345');
      vi.mocked(fs.unlinkSync).mockReturnValue(undefined);

      // Process not found - stale PID
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
        const error = new Error('No such process') as NodeJS.ErrnoException;
        error.code = 'ESRCH';
        throw error;
      });

      await stopCommand({});

      expect(mockExit).toHaveBeenCalledWith(ExitCode.SUCCESS);

      killSpy.mockRestore();
    });
  });

  describe('when running', () => {
    it('should stop server with SIGTERM by default', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('12345');
      vi.mocked(fs.unlinkSync).mockReturnValue(undefined);

      let killCallCount = 0;
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        killCallCount++;
        // First call: check if running (signal 0) - in daemonManager.isRunning()
        if (signal === 0 && killCallCount === 1) {
          return true;
        }
        // Second call: getStatus() check - also signal 0
        if (signal === 0 && killCallCount === 2) {
          return true;
        }
        // Third call: isProcessRunning in stop() - signal 0
        if (signal === 0 && killCallCount === 3) {
          return true;
        }
        // SIGTERM call
        if (signal === 'SIGTERM') {
          return true;
        }
        // waitForExit checks: process exited
        const error = new Error('No such process') as NodeJS.ErrnoException;
        error.code = 'ESRCH';
        throw error;
      });

      await stopCommand({});

      // Issue #3087: the whole process group, not just npm's PID
      expect(killSpy).toHaveBeenCalledWith(-12345, 'SIGTERM');
      expect(mockExit).toHaveBeenCalledWith(ExitCode.SUCCESS);

      killSpy.mockRestore();
    });

    it('should force stop server with SIGKILL when --force is set', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('12345');
      vi.mocked(fs.unlinkSync).mockReturnValue(undefined);

      let killCallCount = 0;
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        killCallCount++;
        // First call: check if running (signal 0)
        if (signal === 0 && killCallCount === 1) {
          return true;
        }
        // Second call: getStatus() check - also signal 0
        if (signal === 0 && killCallCount === 2) {
          return true;
        }
        // Third call: isProcessRunning in stop() - signal 0
        if (signal === 0 && killCallCount === 3) {
          return true;
        }
        // SIGKILL call
        if (signal === 'SIGKILL') {
          return true;
        }
        // waitForExit checks: process exited
        const error = new Error('No such process') as NodeJS.ErrnoException;
        error.code = 'ESRCH';
        throw error;
      });

      await stopCommand({ force: true });

      expect(killSpy).toHaveBeenCalledWith(-12345, 'SIGKILL');
      expect(mockExit).toHaveBeenCalledWith(ExitCode.SUCCESS);

      killSpy.mockRestore();
    });
  });

  describe('error handling', () => {
    it('should exit with UNEXPECTED_ERROR on unexpected exception', async () => {
      vi.mocked(fs.existsSync).mockImplementation(() => {
        throw new Error('Unexpected filesystem error');
      });

      await stopCommand({});

      expect(mockExit).toHaveBeenCalledWith(ExitCode.UNEXPECTED_ERROR);
    });

    it('should log error message on failure', async () => {
      const consoleSpy = vi.spyOn(console, 'error');
      vi.mocked(fs.existsSync).mockImplementation(() => {
        throw new Error('Test error message');
      });

      await stopCommand({});

      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Test error message'));
    });
  });
});
