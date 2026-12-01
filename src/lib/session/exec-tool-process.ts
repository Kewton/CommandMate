/**
 * Start one non-interactive CLI tool run with `execFile` (Issue #4698, split out of
 * `claude-executor.ts`).
 *
 * The one place that hands an argv, a working directory, an environment and a time
 * limit to `execFile` and closes the child's stdin. Two callers: the Schedule / daily
 * summary runs (`executeClaudeCommand`, whose argv and handling stay where they were)
 * and the CLI's headless agy run (`lib/antigravity/headless-run.ts`).
 *
 * Imports node built-ins only (no `@/` alias): the CLI build (`tsconfig.cli.json`,
 * `paths: {}`) reaches this file by a relative path. Each caller composes its own
 * environment; nothing here reads `process.env`.
 *
 * @module lib/session/exec-tool-process
 */

import { execFile, spawn, type ChildProcess, type ExecFileException } from 'child_process';

/** What the run is started with. */
export interface ExecToolProcessOptions {
  /** Working directory of the child. */
  cwd: string;
  /** The child's whole environment (the caller sanitizes it). */
  env: NodeJS.ProcessEnv;
  /** `execFile`'s `maxBuffer` for stdout and stderr each. */
  maxBuffer: number;
  /** `execFile`'s own time limit (kills the child alone); omitted = none. */
  timeoutMs?: number;
  /**
   * Start the child as the leader of its own process group, so a caller can stop the
   * group. `execFile` does not pass `detached` on to `spawn`, so such a run is started
   * with `spawn` and answered in `execFile`'s shape (see {@link spawnDetached}).
   */
  detached?: boolean;
}

/** The answer `execFile` gives once the child is done. */
export type ExecToolProcessCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void;

/**
 * Start `command` with `args` and call `onDone` with `execFile`'s answer.
 *
 * The options object handed to `execFile` carries `cwd`, `env`, `maxBuffer`, and
 * `timeout` / `detached` only when they were given, so the Schedule's run is started
 * with exactly the options it always had.
 *
 * @returns The child (its `pid` is undefined when the spawn itself failed, e.g. ENOENT)
 */
export function execToolProcess(
  command: string,
  args: readonly string[],
  options: ExecToolProcessOptions,
  onDone: ExecToolProcessCallback,
): ChildProcess {
  if (options.detached) return spawnDetached(command, args, options, onDone);
  const child = execFile(
    command,
    args,
    {
      cwd: options.cwd,
      env: options.env,
      maxBuffer: options.maxBuffer,
      ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    },
    (error, stdout, stderr) => onDone(error, String(stdout ?? ''), String(stderr ?? '')),
  );
  // Close stdin immediately to prevent hanging on yes/no prompts
  child.stdin?.end();
  return child;
}

/**
 * `execFile`'s answer for a child started with `spawn(…, { detached: true })`: the output
 * collected up to `maxBuffer` (past it the child is killed and the error's code is
 * `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`), a non-zero exit as an error whose `code` is the
 * exit code, a signal as an error whose `signal` names it, a spawn failure (ENOENT …) as
 * the spawn's own error. Called once, after the child's stdio closed.
 */
function spawnDetached(
  command: string,
  args: readonly string[],
  options: ExecToolProcessOptions,
  onDone: ExecToolProcessCallback,
): ChildProcess {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let size = 0;
  let overflow = false;
  let answered = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const answer = (error: ExecFileException | null): void => {
    if (answered) return;
    answered = true;
    if (timer) clearTimeout(timer);
    onDone(error, Buffer.concat(out).toString('utf8'), Buffer.concat(err).toString('utf8'));
  };
  const collect = (into: Buffer[]) => (chunk: Buffer): void => {
    if (overflow) return;
    size += chunk.length;
    if (size > options.maxBuffer) {
      overflow = true;
      child.kill('SIGKILL');
      return;
    }
    into.push(chunk);
  };
  child.stdout?.on('data', collect(out));
  child.stderr?.on('data', collect(err));
  if (options.timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, options.timeoutMs);
  }
  child.once('error', (error: NodeJS.ErrnoException) => {
    // A spawn that failed never closes its stdio; one that ran is answered on 'close'.
    if (child.pid === undefined) answer(error as ExecFileException);
  });
  child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
    if (overflow) {
      answer(Object.assign(new Error(`stdout maxBuffer length exceeded: ${command}`), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        killed: true,
        signal,
      }) as ExecFileException);
      return;
    }
    if (code === 0 && signal === null) {
      answer(null);
      return;
    }
    answer(Object.assign(new Error(`Command failed: ${command}`), {
      code: code ?? undefined,
      killed: timedOut,
      signal: signal ?? undefined,
    }) as ExecFileException);
  });
  // Close stdin immediately to prevent hanging on yes/no prompts
  child.stdin?.end();
  return child;
}
