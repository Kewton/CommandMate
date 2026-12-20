/**
 * Issue #4723: `ask --headless` when the machine lock `agy-headless` cannot be taken.
 *
 * Before the fix, a lock root the CLI cannot write made the lock core throw (EACCES at
 * takeTicket) and the CLI printed Node's raw error and stack. Now every way the lock is not
 * taken ends with its own lines and the same exit as before, and agy is never started.
 *
 * One table (tests/helpers/table-test), one axis: the state of the lock before the ask. The
 * expectation is the oracle's (ask-headless-lock-error-4723.oracle.ts, which does not import
 * src/). Each row observes the exit code, stderr line by line (exact text, not a pattern),
 * the stack-frame lines, the fake agy's launches and whether the lock directory is left; the
 * `root-not-writable` row also asks once more with the root writable again (review P3-1: the
 * throw left nothing that keeps the next taker out).
 * The #4683 rows (the lock root is not a directory) are outside the oracle: their expectations
 * are written in this file, from the spec.
 * `release()` itself is not spied (an ESM binding): whether the ask released what it took is
 * read from the lock directory left after it, and a release that failed would add its
 * warning line to stderr.
 *
 * A throw without `code` / `path` (`throw-no-code`) cannot come from the real core, which
 * throws errno errors, and an EIO (`throw-eio`) cannot be made on purpose: for those rows only,
 * the core's `acquireMachineLockSync` is replaced through `vi.mock` (every other row goes to
 * the real one).
 *
 * The rows that make the lock unreadable with chmod are skipped, with the reason in their name,
 * when the tests run as uid 0, which chmod does not stop (review P3-3; the same as
 * tests/unit/db/pre-migration-backup-3985.test.ts's `it.skipIf(process.getuid?.() === 0)`).
 *
 * No real agy is ever started (a fake `agy` first on PATH, logging each launch); HOME and
 * CM_VERIFY_LOCK_ROOT are under a `fs.mkdtempSync` dir of `os.tmpdir()`, removed in
 * `afterEach`; chmod is put back in `finally`; fetch answers only the reads the ask makes.
 *
 * @vitest-environment node
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVitestRegister, defineTableTest, type TableRow } from '../../../helpers/table-test';
import { keepOffTheRealServer, restoreFetch } from '../../../helpers/mock-api';
import { acquireMachineLockSync } from '../../../../src/lib/verification/machine-lock-sync-core.generated';
import { antigravityNoticeLines } from '../../../../src/cli/utils/antigravity-notice';
import { LOCK_STATES, askHeadlessLockOracle, type LockOutcome, type LockState } from './ask-headless-lock-error-4723.oracle';

keepOffTheRealServer();

/** When set, the lock core's acquire throws it (the `throw-no-code` row); otherwise the real core. */
const fakeAcquire = vi.hoisted(() => ({ throws: null as unknown }));
vi.mock('../../../../src/lib/verification/machine-lock-sync-core.generated', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../src/lib/verification/machine-lock-sync-core.generated')>();
  return {
    ...real,
    acquireMachineLockSync: (...args: Parameters<typeof real.acquireMachineLockSync>) => {
      if (fakeAcquire.throws !== null) throw fakeAcquire.throws;
      return real.acquireMachineLockSync(...args);
    },
  };
});

const LOCK_NAME = 'agy-headless';
const WT = 'wt-4723';
const CONVERSATION = '6f1c2a9e-1b7d-4c3a-9e1f-0a2b3c4d5e6f';
const HEADLESS = [WT, 'hello', '--instance', 'antigravity', '--headless'];

class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

let exitCode: number | undefined;
vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
  const resolved = typeof code === 'number' ? code : 0;
  if (exitCode === undefined) exitCode = resolved;
  throw new ExitSignal(resolved);
}) as never);
vi.spyOn(console, 'log').mockImplementation(() => {});
const mockError = vi.spyOn(console, 'error').mockImplementation(() => {});
const mockWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
const mockStderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);

interface Sandbox {
  root: string;
  lockRoot: string;
  worktreeDir: string;
  logPath: string;
}
let sandbox: Sandbox;

function fakeAgyScript(logPath: string): string {
  return [
    '#!/bin/sh',
    `echo "$$" >> '${logPath}'`,
    `echo '{"conversation_id":"${CONVERSATION}","status":"SUCCESS","response":"hello from the fake agy"}'`,
    'exit 0',
    '',
  ].join('\n');
}

function launches(): number {
  if (!fs.existsSync(sandbox.logPath)) return 0;
  return fs.readFileSync(sandbox.logPath, 'utf8').split('\n').filter((line) => line !== '').length;
}

function respond(status: number, data: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected: false,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  } as unknown as Response;
}

function mockServer(): void {
  global.fetch = vi.fn((input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const { pathname } = new URL(url);
    if (method === 'GET' && pathname === '/api/capabilities') {
      return Promise.resolve(respond(200, { serverVersion: '0.0.0-test', capabilities: ['resolve-session-target'] }));
    }
    if (method === 'GET' && /^\/api\/worktrees\/[^/]+\/resolve-target$/.test(pathname)) {
      return Promise.resolve(respond(200, { cliToolId: 'antigravity', instanceId: 'antigravity', resolvedBy: 'primary', conflict: null }));
    }
    if (method === 'GET' && pathname === '/api/worktrees') {
      return Promise.resolve(respond(200, {
        worktrees: [{ id: WT, name: 'g', path: sandbox.worktreeDir, repositoryPath: sandbox.root, repositoryName: 'repo' }],
        repositories: [],
        statusIncluded: false,
      }));
    }
    return Promise.reject(new Error(`unexpected request: ${method} ${url}`));
  }) as unknown as typeof fetch;
}

const ORIGIN_ENV = [
  'TMUX', 'CLAUDECODE', 'CM_RUN_ORIGIN', 'CM_WORKTREE_ID', 'CM_AGENT_WORKTREE_ID',
  'CM_INSTANCE_ID', 'CM_AGENT_INSTANCE_ID', 'CM_CLI_TOOL', 'CM_AGENT_TOOL', 'CM_ANTIGRAVITY_USAGE',
];

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-4723-'));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const lockRoot = path.join(root, 'locks');
  const worktreeDir = path.join(root, 'worktree');
  for (const dir of [bin, home, worktreeDir]) fs.mkdirSync(dir);
  const logPath = path.join(root, 'agy-launches.log');
  fs.writeFileSync(path.join(bin, 'agy'), fakeAgyScript(logPath), { mode: 0o755 });
  sandbox = { root, lockRoot, worktreeDir, logPath };

  // The fake dir first, always: the real agy is never resolved.
  vi.stubEnv('PATH', `${bin}:/usr/bin:/bin`);
  vi.stubEnv('HOME', home);
  vi.stubEnv('CM_VERIFY_LOCK_ROOT', lockRoot);
  vi.stubEnv('CM_PORT', '3999');
  for (const name of ORIGIN_ENV) vi.stubEnv(name, undefined);
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('CM_HOOK_')) vi.stubEnv(name, undefined);
  }
  // A caller the fence allows: an AI agent.
  vi.stubEnv('CLAUDECODE', '1');
  mockServer();
  exitCode = undefined;
});

afterEach(() => {
  restoreFetch();
  vi.unstubAllEnvs();
  // Whatever a row left unwritable, the sandbox is removed whole.
  for (const dir of [sandbox.lockRoot, path.join(sandbox.lockRoot, `${LOCK_NAME}.lock`)]) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // not there
    }
  }
  fs.rmSync(sandbox.root, { recursive: true, force: true });
  mockError.mockClear();
  mockWarn.mockClear();
  mockStderrWrite.mockClear();
});

function stderrLines(): string[] {
  const notice = new Set(antigravityNoticeLines());
  return [
    ...mockError.mock.calls.map((c) => c.map(String).join(' ')),
    ...mockWarn.mock.calls.map((c) => c.map(String).join(' ')),
    ...mockStderrWrite.mock.calls.map((c) => String(c[0])),
  ]
    .join('\n')
    .split('\n')
    .filter((line) => line !== '' && !notice.has(line))
    .map((line) => line.split(sandbox.lockRoot).join('<lockRoot>'));
}

async function runAsk(): Promise<number> {
  try {
    const { createAskCommand } = await import('../../../../src/cli/commands/ask');
    await createAskCommand().parseAsync(['node', 'ask', ...HEADLESS]);
  } catch (error) {
    // Before the fix the lock core's EACCES came out of the command: that is what the CLI
    // printed (Node's error and its stack), with exit 1.
    if (!(error instanceof ExitSignal)) {
      console.error(String((error as Error)?.stack ?? error));
      if (exitCode === undefined) exitCode = 1;
    }
  }
  return exitCode ?? 0;
}

/** Ask once with the lock in `state`; every chmod is put back before the observation is returned. */
async function askWithLock(state: LockState): Promise<LockOutcome> {
  const lockDir = path.join(sandbox.lockRoot, `${LOCK_NAME}.lock`);
  let held: { release: () => unknown } | null = null;
  const restore: string[] = [];
  try {
    if (state === 'held-owner') {
      const handle = acquireMachineLockSync(LOCK_NAME, { root: sandbox.lockRoot, timeoutMs: 0 });
      if (!handle.acquired) throw new Error('the test could not take the lock');
      held = handle;
    } else if (state === 'held-no-owner') {
      fs.mkdirSync(lockDir, { recursive: true });
    } else if (state === 'unreadable-lock-dir') {
      fs.mkdirSync(lockDir, { recursive: true });
      fs.chmodSync(lockDir, 0o000);
      restore.push(lockDir);
    } else if (state === 'throw-no-code') {
      fakeAcquire.throws = new Error('the lock core failed\nwith a second line');
    } else if (state === 'throw-eio') {
      const queue = path.join(sandbox.lockRoot, `${LOCK_NAME}.queue`);
      fakeAcquire.throws = Object.assign(new Error(`EIO: i/o error, mkdir '${queue}'`), { code: 'EIO', path: queue });
    } else if (state === 'root-not-writable') {
      fs.mkdirSync(sandbox.lockRoot, { recursive: true });
      fs.chmodSync(sandbox.lockRoot, 0o500);
      restore.push(sandbox.lockRoot);
    }
    const exit = await runAsk();
    const stderr = stderrLines();
    const outcome: LockOutcome = {
      exit,
      stderr,
      stackLines: stderr.filter((line) => /^\s+at /.test(line)).length,
      launches: launches(),
      lockDirAfter: fs.existsSync(lockDir),
      again: null,
    };
    if (state === 'root-not-writable') {
      // Review P3-1: the root writable again, the next ask must take the lock and start agy.
      for (const dir of restore.splice(0)) fs.chmodSync(dir, 0o700);
      exitCode = undefined;
      outcome.again = { exit: await runAsk(), launches: launches() };
    }
    return outcome;
  } finally {
    for (const dir of restore) fs.chmodSync(dir, 0o700);
    fakeAcquire.throws = null;
    held?.release();
  }
}

/** The rows chmod makes unreadable: chmod does not stop uid 0, so they cannot be made there. */
const CHMOD_ROWS: readonly LockState[] = ['unreadable-lock-dir', 'root-not-writable'];
const AS_ROOT = process.getuid?.() === 0;
const UID0_SKIP = ' — skipped: running as uid 0, which chmod does not keep out (review P3-3)';

/** vitest's register, with the chmod rows `it.skip`ped (reason in the name) under uid 0. */
const register = createVitestRegister({
  describe,
  it: (name, fn) => {
    const chmodRow = CHMOD_ROWS.some((state) => name.includes(JSON.stringify(state)));
    if (AS_ROOT && chmodRow) it.skip(`${name}${UID0_SKIP}`, fn);
    else it(name, fn);
  },
});

defineTableTest<LockOutcome>({
  name: 'ask --headless: every way the lock is not taken ends with its own lines, and agy is not started (Issue #4723)',
  axes: {
    lock: { values: LOCK_STATES, neutral: 'free' },
  },
  oracle: askHeadlessLockOracle,
  run: (row: TableRow) => askWithLock(row.lock as LockState),
}, register);

/**
 * Issue #4683 (#4740 束 2-3): when the lock root is a regular file, the lock core's
 * `mkdirSync(root, { recursive: true })` throws EEXIST at the root itself; when the root or
 * one of its parents is not a directory it throws ENOTDIR at the root, and the second line
 * names only the configured root (or its parents in words), never an ancestor it cannot show
 * blocked the acquisition. The second line says what is wrong and what to do, not ask for the
 * first line to be reported. An EEXIST at another path (a file at the queue) and an EIO at
 * the root keep the report line.
 */
describe('ask --headless: the lock root is not a directory (#4683)', () => {
  async function askOnce(): Promise<LockOutcome> {
    const exit = await runAsk();
    const stderr = stderrLines();
    return {
      exit,
      stderr,
      stackLines: stderr.filter((line) => /^\s+at /.test(line)).length,
      launches: launches(),
      lockDirAfter: fs.existsSync(path.join(sandbox.lockRoot, `${LOCK_NAME}.lock`)),
      again: null,
    };
  }

  it('root is a regular file: exit 1, the two lines say what is wrong and what to do, no stack, agy not started', async () => {
    fs.writeFileSync(sandbox.lockRoot, 'not a directory');
    expect(await askOnce()).toEqual({
      exit: 1,
      stderr: [
        `Error: the lock ${LOCK_NAME} could not be read (EEXIST at <lockRoot>). Nothing was started.`,
        '<lockRoot> is not a directory: move it aside (ls -la <lockRoot>), then ask again.',
      ],
      stackLines: 0,
      launches: 0,
      lockDirAfter: false,
      again: null,
    });
  });

  it('root under a regular file: ENOTDIR names only the configured root, not the parent file', async () => {
    fs.writeFileSync(sandbox.lockRoot, 'not a directory');
    vi.stubEnv('CM_VERIFY_LOCK_ROOT', path.join(sandbox.lockRoot, 'locks'));
    expect(await askOnce()).toEqual({
      exit: 1,
      stderr: [
        `Error: the lock ${LOCK_NAME} could not be read (ENOTDIR at <lockRoot>/locks). Nothing was started.`,
        '<lockRoot>/locks or one of its parents is not a directory: check them with ls -la, or set CM_VERIFY_LOCK_ROOT to a directory, then ask again.',
      ],
      stackLines: 0,
      launches: 0,
      lockDirAfter: false,
      again: null,
    });
  });

  it('root under a regular file two levels up: ENOTDIR names only the configured root, not the file two levels up', async () => {
    fs.writeFileSync(sandbox.lockRoot, 'not a directory');
    vi.stubEnv('CM_VERIFY_LOCK_ROOT', path.join(sandbox.lockRoot, 'a', 'b'));
    expect(await askOnce()).toEqual({
      exit: 1,
      stderr: [
        `Error: the lock ${LOCK_NAME} could not be read (ENOTDIR at <lockRoot>/a/b). Nothing was started.`,
        '<lockRoot>/a/b or one of its parents is not a directory: check them with ls -la, or set CM_VERIFY_LOCK_ROOT to a directory, then ask again.',
      ],
      stackLines: 0,
      launches: 0,
      lockDirAfter: false,
      again: null,
    });
  });

  it('ENOTDIR with an ancestor that cannot be inspected: same single line for the configured root, no crash', async () => {
    fs.writeFileSync(sandbox.lockRoot, 'not a directory');
    vi.stubEnv('CM_VERIFY_LOCK_ROOT', path.join(sandbox.lockRoot, 'locks'));
    const realLstat = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => {
      if (String(target).startsWith(sandbox.lockRoot)) {
        throw Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' });
      }
      return realLstat(target, options as never);
    }) as typeof fs.lstatSync);
    try {
      expect(await askOnce()).toEqual({
        exit: 1,
        stderr: [
          `Error: the lock ${LOCK_NAME} could not be read (ENOTDIR at <lockRoot>/locks). Nothing was started.`,
          '<lockRoot>/locks or one of its parents is not a directory: check them with ls -la, or set CM_VERIFY_LOCK_ROOT to a directory, then ask again.',
        ],
        stackLines: 0,
        launches: 0,
        lockDirAfter: false,
        again: null,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('ENOTDIR with .. in the root: names only the configured string, not a or b', async () => {
    fs.mkdirSync(sandbox.lockRoot);
    fs.writeFileSync(path.join(sandbox.lockRoot, 'a'), 'not a directory');
    fs.writeFileSync(path.join(sandbox.lockRoot, 'b'), 'not a directory');
    vi.stubEnv('CM_VERIFY_LOCK_ROOT', `${sandbox.lockRoot}/a/../b/locks`);
    expect(await askOnce()).toEqual({
      exit: 1,
      stderr: [
        `Error: the lock ${LOCK_NAME} could not be read (ENOTDIR at <lockRoot>/a/../b/locks). Nothing was started.`,
        '<lockRoot>/a/../b/locks or one of its parents is not a directory: check them with ls -la, or set CM_VERIFY_LOCK_ROOT to a directory, then ask again.',
      ],
      stackLines: 0,
      launches: 0,
      lockDirAfter: false,
      again: null,
    });
  });

  it('EIO at the root: not a missing directory, keeps the report line', async () => {
    fakeAcquire.throws = Object.assign(new Error(`EIO: i/o error, mkdir '${sandbox.lockRoot}'`), {
      code: 'EIO',
      path: sandbox.lockRoot,
    });
    try {
      expect(await askOnce()).toEqual({
        exit: 1,
        stderr: [
          'Error: the lock agy-headless could not be read (EIO at <lockRoot>). Nothing was started.',
          'If asking again gives the same error, report the line above with its reason.',
        ],
        stackLines: 0,
        launches: 0,
        lockDirAfter: false,
        again: null,
      });
    } finally {
      fakeAcquire.throws = null;
    }
  });

  it('a regular file at the queue path: EEXIST at the queue, not the root, keeps the report line', async () => {
    fs.mkdirSync(sandbox.lockRoot);
    const queue = path.join(sandbox.lockRoot, `${LOCK_NAME}.queue`);
    fs.writeFileSync(queue, 'not a queue directory');
    expect(await askOnce()).toEqual({
      exit: 1,
      stderr: [
        `Error: the lock ${LOCK_NAME} could not be read (EEXIST at <lockRoot>/${LOCK_NAME}.queue). Nothing was started.`,
        'If asking again gives the same error, report the line above with its reason.',
      ],
      stackLines: 0,
      launches: 0,
      lockDirAfter: false,
      again: null,
    });
  });
});
