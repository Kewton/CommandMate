/**
 * Start `commandmate ask … --headless` as a process of its own (Issue #4698): the runner
 * (`agy-headless-cli-runner.ts`) bundled once per test file with esbuild into a temporary
 * directory, run with this node. Every place it uses (HOME, the lock root, the notice's
 * directory, the fake agy's directory) is a temporary directory of the caller; the
 * environment is built from nothing but those (the session the tests run in is not
 * passed on). The origin is an AI agent (`CLAUDECODE=1`) unless the caller says otherwise.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import type { HeadlessRunnerConfig } from './agy-headless-cli-runner';
import type { FakeRequest, FakeServerConfig } from './agy-headless-fake-server';

const RUNNER = path.resolve(__dirname, 'agy-headless-cli-runner.ts');

let bundleDir: string | null = null;

/** The bundled runner (built on first use, under os.tmpdir()). */
export function headlessRunnerBundle(): string {
  if (bundleDir === null) bundleDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-agy-runner-4698-')));
  const outfile = path.join(bundleDir, 'runner.cjs');
  if (!fs.existsSync(outfile)) {
    buildSync({ entryPoints: [RUNNER], bundle: true, platform: 'node', format: 'cjs', outfile, logLevel: 'error', target: 'node22' });
  }
  return outfile;
}

/** Remove the bundle's directory (afterAll). */
export function removeHeadlessRunnerBundle(): void {
  if (bundleDir !== null) fs.rmSync(bundleDir, { recursive: true, force: true });
  bundleDir = null;
}

/** The temporary places one CLI run uses. */
export interface CliPlaces {
  home: string;
  lockRoot: string;
  notice: string;
  bin: string;
  worktree: string;
  /** Where the runner writes its requests and the test its marker files. */
  scratch: string;
}

/** What a finished CLI process left. */
export interface CliOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderrLines: string[];
  /** The requests it made of the fake server. */
  requests: FakeRequest[];
}

export interface CliProcess {
  child: ChildProcess;
  pid: number;
  done: Promise<CliOutcome>;
}

let serial = 0;

/** Start one CLI process. `stdoutPaused`: do not read stdout until `resumeStdout` (a slow reader). */
export function startHeadlessCli(
  places: CliPlaces,
  args: string[],
  options: {
    server?: Partial<FakeServerConfig>;
    worktreeId?: string;
    env?: Record<string, string>;
    goFile?: string;
    exitFile?: string;
    seams?: HeadlessRunnerConfig['seams'];
    slowStdoutMs?: number;
  } = {},
): CliProcess {
  serial += 1;
  const requestsFile = path.join(places.scratch, `requests-${process.pid}-${serial}.jsonl`);
  const worktreeId = options.worktreeId ?? 'wt1';
  const config: HeadlessRunnerConfig = {
    args,
    server: {
      worktreeId,
      worktreePath: places.worktree,
      roster: { agy: 'antigravity' },
      defaultTool: 'antigravity',
      ...options.server,
    },
    requestsFile,
    goFile: options.goFile,
    exitFile: options.exitFile,
    seams: options.seams,
  };
  const env: NodeJS.ProcessEnv = {
    PATH: `${places.bin}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    HOME: places.home,
    TMPDIR: os.tmpdir(),
    NODE_ENV: 'test',
    CM_VERIFY_LOCK_ROOT: places.lockRoot,
    CM_ANTIGRAVITY_NOTICE_DIR: places.notice,
    CM_PORT: '3999',
    CLAUDECODE: '1',
    ...options.env,
    CM_TEST_HEADLESS_RUNNER: JSON.stringify(config),
  };
  const child = spawn(process.execPath, [headlessRunnerBundle()], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (typeof child.pid !== 'number') throw new Error('the CLI process did not start');
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
  const readStdout = (): void => {
    child.stdout?.on('data', (chunk: Buffer) => {
      out.push(chunk);
      if (options.slowStdoutMs) {
        child.stdout?.pause();
        setTimeout(() => child.stdout?.resume(), options.slowStdoutMs);
      }
    });
  };
  if (options.slowStdoutMs) setTimeout(readStdout, options.slowStdoutMs);
  else readStdout();
  const done = new Promise<CliOutcome>((resolve) => {
    child.once('close', (code, signal) => {
      let requests: FakeRequest[] = [];
      try {
        requests = fs.readFileSync(requestsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as FakeRequest);
      } catch {
        requests = [];
      }
      resolve({
        code,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderrLines: Buffer.concat(err).toString('utf8').split('\n').filter((line) => line !== ''),
        requests,
      });
    });
  });
  return { child, pid: child.pid, done };
}

/** The code in `Error [CODE]: …` of the first such line, `Error:` for a plain error line, else null. */
export function firstErrorCode(lines: readonly string[]): string | null {
  for (const line of lines) {
    const coded = /^Error \[([A-Z_]+)\]:/.exec(line);
    if (coded) return coded[1];
    if (line.startsWith('Error: ')) return 'Error:';
  }
  return null;
}
