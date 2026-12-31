/**
 * Start Command Tests
 * Tests for commandmate start command
 * Issue #125: Updated to test getEnvPath and getPidFilePath usage
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as childProcess from 'child_process';

vi.mock('fs');
vi.mock('child_process');
vi.mock('dotenv', () => ({
  config: vi.fn(() => ({
    parsed: {
      CM_ROOT_DIR: '/mock/repos',
      CM_PORT: '3000',
      CM_BIND: '127.0.0.1',
    },
  })),
}));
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
// Issue #3752: under the full fs mock the real config dir cannot be resolved, which made the
// daemon fall back to 'ignore' silently. Give the log path a directory so both outcomes
// (log opened / log not openable) are decided by the fs mocks alone.
vi.mock('../../../../src/cli/utils/install-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/cli/utils/install-context')>()),
  getConfigDir: vi.fn(() => '/mock/home/.commandmate'),
}));
vi.mock('../../../../src/cli/utils/env-setup', () => ({
  getEnvPath: vi.fn(() => '/mock/home/.commandmate/.env'),
  getPidFilePath: vi.fn(() => '/mock/home/.commandmate/.commandmate.pid'),
}));
// Issue #5021: a start looks for sessions `commandmate remote` left open. None here: the mocked
// fs would answer with something no record looks like.
vi.mock('../../../../src/cli/utils/remote-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/cli/utils/remote-state')>()),
  inspectRemoteRecords: () => [],
}));

// Import after mocking
import { startCommand } from '../../../../src/cli/commands/start';
import { ExitCode } from '../../../../src/cli/types';
import { DaemonManager } from '../../../../src/cli/utils/daemon';
import { getEnvPath, getPidFilePath } from '../../../../src/cli/utils/env-setup';
import { config as dotenvConfig } from 'dotenv';

const originalIsRunning = DaemonManager.prototype.isRunning;

describe('startCommand', () => {
  let mockExit: ReturnType<typeof vi.fn>;
  let isRunningCalls = 0;

  beforeEach(() => {
    mockExit = vi.fn();
    vi.spyOn(process, 'exit').mockImplementation(mockExit as unknown as typeof process.exit);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.clearAllMocks();
    isRunningCalls = 0;
    vi.spyOn(DaemonManager.prototype, 'isRunning').mockImplementation(function (
      this: DaemonManager
    ): Promise<boolean> {
      isRunningCalls += 1;
      if (isRunningCalls > 1) return Promise.resolve(true);
      return originalIsRunning.call(this);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('.env check (Issue #125)', () => {
    it('should exit with CONFIG_ERROR when .env does not exist', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      await startCommand({});

      expect(mockExit).toHaveBeenCalledWith(ExitCode.CONFIG_ERROR);
    });

    it('should use getEnvPath for .env path resolution', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      await startCommand({});

      expect(getEnvPath).toHaveBeenCalled();
    });

    it('should use getPidFilePath for PID file path resolution', async () => {
      vi.mocked(fs.existsSync).mockImplementation((path) => {
        if (typeof path === 'string' && path.endsWith('.env')) {
          return true;
        }
        return false;
      });
      vi.mocked(fs.openSync).mockReturnValue(3);
      vi.mocked(fs.writeSync).mockReturnValue(5);
      vi.mocked(fs.closeSync).mockReturnValue(undefined);

      const mockChild = {
        pid: 12345,
        unref: vi.fn(),
        on: vi.fn(),
      };
      vi.mocked(childProcess.spawn).mockReturnValue(mockChild as unknown as childProcess.ChildProcess);

      await startCommand({ daemon: true });

      expect(getPidFilePath).toHaveBeenCalled();
    });

    it('should load .env file using dotenv in foreground mode', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);

      const mockChild = {
        pid: 12345,
        on: vi.fn((event: string, _callback: (code: number) => void) => {
          if (event === 'close') {
            // Don't call callback to avoid process.exit
          }
          return mockChild;
        }),
      };
      vi.mocked(childProcess.spawn).mockReturnValue(mockChild as unknown as childProcess.ChildProcess);

      // Start in foreground mode (no daemon flag)
      // Note: This won't complete because we don't trigger 'close' event
      startCommand({});

      // Give it time to set up
      await new Promise(resolve => setTimeout(resolve, 10));

      // Verify dotenv.config was called with correct path
      expect(dotenvConfig).toHaveBeenCalledWith({ path: '/mock/home/.commandmate/.env' });
    });

    it('should pass .env values to child process in foreground mode', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);

      const mockChild = {
        pid: 12345,
        on: vi.fn(() => mockChild),
      };
      vi.mocked(childProcess.spawn).mockReturnValue(mockChild as unknown as childProcess.ChildProcess);

      // Start in foreground mode
      startCommand({});

      await new Promise(resolve => setTimeout(resolve, 10));

      // Verify spawn was called with env containing .env values
      expect(childProcess.spawn).toHaveBeenCalledWith(
        'npm',
        ['run', 'start'],
        expect.objectContaining({
          env: expect.objectContaining({
            CM_ROOT_DIR: '/mock/repos',
            CM_PORT: '3000',
            CM_BIND: '127.0.0.1',
          }),
        })
      );
    });
  });

  describe('daemon mode', () => {
    it('should start in background when --daemon is set', async () => {
      vi.mocked(fs.existsSync).mockImplementation((path) => {
        if (typeof path === 'string' && path.endsWith('.env')) {
          return true;
        }
        return false;
      });
      vi.mocked(fs.openSync).mockReturnValue(3);
      vi.mocked(fs.writeSync).mockReturnValue(5);
      vi.mocked(fs.closeSync).mockReturnValue(undefined);

      const mockChild = {
        pid: 12345,
        unref: vi.fn(),
        on: vi.fn(),
      };
      vi.mocked(childProcess.spawn).mockReturnValue(mockChild as unknown as childProcess.ChildProcess);

      // Issue #3752: the log cannot be opened here, so the server output is discarded.
      vi.mocked(fs.mkdirSync).mockImplementation(() => {
        throw new Error('EACCES');
      });

      await startCommand({ daemon: true });

      expect(childProcess.spawn).toHaveBeenCalledWith(
        'npm',
        expect.any(Array),
        expect.objectContaining({
          detached: true,
          stdio: 'ignore',
        })
      );
      expect(mockChild.unref).toHaveBeenCalled();
      expect(mockExit).toHaveBeenCalledWith(ExitCode.SUCCESS);
    });

    it('should hand the server log descriptor to the daemon when the log opens (Issue #3752)', async () => {
      vi.mocked(fs.existsSync).mockImplementation((path) => typeof path === 'string' && path.endsWith('.env'));
      vi.mocked(fs.mkdirSync).mockReset();
      vi.mocked(fs.lstatSync).mockImplementation(() => {
        const err = new Error('ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      });
      vi.mocked(fs.openSync).mockReturnValue(3);
      vi.mocked(fs.writeSync).mockReturnValue(5);
      vi.mocked(fs.closeSync).mockReturnValue(undefined);
      const mockChild = { pid: 12345, unref: vi.fn(), on: vi.fn() };
      vi.mocked(childProcess.spawn).mockReturnValue(mockChild as unknown as childProcess.ChildProcess);

      await startCommand({ daemon: true });

      expect(childProcess.spawn).toHaveBeenCalledWith(
        'npm',
        expect.any(Array),
        expect.objectContaining({ detached: true, stdio: ['ignore', 3, 3] })
      );
      expect(fs.closeSync).toHaveBeenCalledWith(3);
    });

    it('should fail when already running', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('99999');

      const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);

      await startCommand({ daemon: true });

      expect(mockExit).toHaveBeenCalledWith(ExitCode.START_FAILED);

      killSpy.mockRestore();
    });

    it('should use dev mode when --dev is set', async () => {
      vi.mocked(fs.existsSync).mockImplementation((path) => {
        if (typeof path === 'string' && path.endsWith('.env')) {
          return true;
        }
        return false;
      });
      vi.mocked(fs.openSync).mockReturnValue(3);
      vi.mocked(fs.writeSync).mockReturnValue(5);
      vi.mocked(fs.closeSync).mockReturnValue(undefined);

      const mockChild = {
        pid: 12345,
        unref: vi.fn(),
        on: vi.fn(),
      };
      vi.mocked(childProcess.spawn).mockReturnValue(mockChild as unknown as childProcess.ChildProcess);

      await startCommand({ daemon: true, dev: true });

      expect(childProcess.spawn).toHaveBeenCalledWith(
        'npm',
        ['run', 'dev'],
        expect.any(Object)
      );
      expect(mockExit).toHaveBeenCalledWith(ExitCode.SUCCESS);
    });

    it('should use custom port when --port is set', async () => {
      vi.mocked(fs.existsSync).mockImplementation((path) => {
        if (typeof path === 'string' && path.endsWith('.env')) {
          return true;
        }
        return false;
      });
      vi.mocked(fs.openSync).mockReturnValue(3);
      vi.mocked(fs.writeSync).mockReturnValue(5);
      vi.mocked(fs.closeSync).mockReturnValue(undefined);

      const mockChild = {
        pid: 12345,
        unref: vi.fn(),
        on: vi.fn(),
      };
      vi.mocked(childProcess.spawn).mockReturnValue(mockChild as unknown as childProcess.ChildProcess);

      await startCommand({ daemon: true, port: 4000 });

      expect(childProcess.spawn).toHaveBeenCalledWith(
        'npm',
        expect.any(Array),
        expect.objectContaining({
          env: expect.objectContaining({
            CM_PORT: '4000',
          }),
        })
      );
      expect(mockExit).toHaveBeenCalledWith(ExitCode.SUCCESS);
    });
  });

  // Issue #764: Removed the empty `describe.skip('foreground mode')` placeholder
  // (it contained only a no-op test). Foreground mode relies on child-process
  // event handlers that trigger process.exit, which terminates the Vitest worker,
  // so it cannot be unit-tested here. Foreground startup is covered by
  // integration/e2e tests instead.

  describe('error handling', () => {
    it('should exit with UNEXPECTED_ERROR on unexpected exception', async () => {
      vi.mocked(fs.existsSync).mockImplementation(() => {
        throw new Error('Unexpected filesystem error');
      });

      await startCommand({});

      expect(mockExit).toHaveBeenCalledWith(ExitCode.UNEXPECTED_ERROR);
    });

    it('should log error message on failure', async () => {
      const consoleSpy = vi.spyOn(console, 'error');
      vi.mocked(fs.existsSync).mockImplementation(() => {
        throw new Error('Test error message');
      });

      await startCommand({});

      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Test error message'));
    });

    it('should exit with START_FAILED when daemon start fails', async () => {
      vi.mocked(fs.existsSync).mockImplementation((path) => {
        if (typeof path === 'string' && path.endsWith('.env')) {
          return true;
        }
        return false;
      });
      vi.mocked(fs.openSync).mockImplementation(() => {
        throw new Error('Failed to write PID file');
      });

      const mockChild = {
        pid: 12345,
        unref: vi.fn(),
        on: vi.fn(),
      };
      vi.mocked(childProcess.spawn).mockReturnValue(mockChild as unknown as childProcess.ChildProcess);

      await startCommand({ daemon: true });

      expect(mockExit).toHaveBeenCalledWith(ExitCode.START_FAILED);
    });
  });
});
