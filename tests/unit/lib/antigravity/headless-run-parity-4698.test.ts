/**
 * What the headless run restates instead of importing, pinned to the original, and the
 * detached start of `execToolProcess` (Issue #4698, design-4698-v4 §2-4・§11-9).
 *
 * The CLI build has no `@/` alias, so `headless-run.ts` cannot import the Schedule's
 * constants from `claude-executor.ts` (which imports `@/…`). It restates three numbers;
 * each is pinned here to the executor's, so the two cannot drift. `stripAnsi` is not
 * restated: the headless file imports `detection/ansi.ts`, the very function
 * `detection/cli-patterns.ts` re-exports (asserted by identity).
 *
 * `execToolProcess` with `detached: true` starts the child with `spawn` (execFile does not
 * pass `detached` on) and answers in execFile's shape. Real node children only, each
 * under os.tmpdir() as cwd; the directory is removed after each test. Negative control:
 * without `detached` the child is in this process's group.
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  AGY_HEADLESS_MAX_COMBINED_OUTPUT,
  AGY_HEADLESS_MAX_MESSAGE_LENGTH,
  AGY_HEADLESS_MAX_PRINTED_OUTPUT,
  lastLines,
  printableOutput,
} from '@/lib/antigravity/headless-run';
import { MAX_MESSAGE_LENGTH, MAX_OUTPUT_SIZE, MAX_STORED_OUTPUT_SIZE } from '@/lib/session/claude-executor';
import { stripAnsi as stripAnsiOfAnsi } from '@/lib/detection/ansi';
import { stripAnsi as stripAnsiOfPatterns } from '@/lib/detection/cli-patterns';
import { execToolProcess, type ExecToolProcessCallback } from '@/lib/session/exec-tool-process';

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-agy-exec-4698-')));
  made.push(dir);
  return dir;
}

type Answer = { error: Parameters<ExecToolProcessCallback>[0]; stdout: string; stderr: string; pid: number | undefined; pgid: number | null };

function run(command: string, args: string[], options: { detached?: boolean; maxBuffer?: number } = {}): Promise<Answer> {
  return new Promise((resolve) => {
    let pgid: number | null = null;
    const child = execToolProcess(
      command,
      args,
      { cwd: tempDir(), env: process.env, maxBuffer: options.maxBuffer ?? 1024 * 1024, detached: options.detached },
      (error, stdout, stderr) => resolve({ error, stdout, stderr, pid: child.pid, pgid }),
    );
    if (typeof child.pid === 'number') {
      const ps = spawnSync('/bin/ps', ['-o', 'pgid=', '-p', String(child.pid)], { encoding: 'utf8' });
      const n = Number(String(ps.stdout ?? '').trim());
      pgid = Number.isInteger(n) && n > 0 ? n : null;
    }
  });
}

const node = process.execPath;
const SLOW = 'setTimeout(() => {}, 300);';

describe('the restated numbers equal the Schedule executor\'s (#4698 §11-9)', () => {
  it('message length, buffer and printed output', () => {
    expect({
      message: AGY_HEADLESS_MAX_MESSAGE_LENGTH,
      buffer: AGY_HEADLESS_MAX_COMBINED_OUTPUT,
      printed: AGY_HEADLESS_MAX_PRINTED_OUTPUT,
    }).toEqual({ message: MAX_MESSAGE_LENGTH, buffer: MAX_OUTPUT_SIZE, printed: MAX_STORED_OUTPUT_SIZE });
  });

  it('stripAnsi is the one function cli-patterns re-exports', () => {
    expect(stripAnsiOfAnsi).toBe(stripAnsiOfPatterns);
  });

  it('printableOutput cuts at the printed limit and says so; lastLines keeps the last non-empty lines', () => {
    expect(printableOutput('ok')).toEqual({ output: 'ok', truncated: false });
    const over = printableOutput('a'.repeat(AGY_HEADLESS_MAX_PRINTED_OUTPUT + 1));
    expect({ length: over.output.length, truncated: over.truncated }).toEqual({ length: AGY_HEADLESS_MAX_PRINTED_OUTPUT, truncated: true });
    expect(lastLines('1\n\n2\n3\n', 2)).toEqual(['2', '3']);
  });

  it('printableOutput never cuts inside a character: an incomplete UTF-8 sequence at the cut is dropped (#4698)', () => {
    // 'あ' is 3 bytes: one ASCII byte first puts every character across the 100 KB line.
    const text = `a${'あ'.repeat(AGY_HEADLESS_MAX_PRINTED_OUTPUT)}`;
    const cut = printableOutput(text);
    expect(cut.truncated).toBe(true);
    expect(cut.output).not.toContain('\uFFFD');
    expect(Buffer.byteLength(cut.output, 'utf-8')).toBeLessThanOrEqual(AGY_HEADLESS_MAX_PRINTED_OUTPUT);
    expect(Buffer.byteLength(cut.output, 'utf-8')).toBeGreaterThan(AGY_HEADLESS_MAX_PRINTED_OUTPUT - 3);
    // negative control: an ASCII text is cut at the limit itself
    expect(printableOutput('b'.repeat(AGY_HEADLESS_MAX_PRINTED_OUTPUT + 5)).output).toHaveLength(AGY_HEADLESS_MAX_PRINTED_OUTPUT);
  });
});

describe('execToolProcess, detached (#4698 §2-4)', () => {
  it('answers like execFile: stdout and stderr, no error; the child leads its own group', async () => {
    const answer = await run(node, ['-e', `process.stdout.write('out'); process.stderr.write('err'); ${SLOW}`], { detached: true });
    expect({ error: answer.error, stdout: answer.stdout, stderr: answer.stderr }).toEqual({ error: null, stdout: 'out', stderr: 'err' });
    expect(answer.pgid).toBe(answer.pid);
  });

  it('negative control: without detached the child is in this process\'s group', async () => {
    const answer = await run(node, ['-e', SLOW]);
    expect(answer.error).toBeNull();
    expect(answer.pgid).not.toBe(answer.pid);
  });

  it('a non-zero exit is an error whose code is the exit code', async () => {
    const answer = await run(node, ['-e', 'process.exit(3)'], { detached: true });
    expect({ code: answer.error?.code, signal: answer.error?.signal ?? null }).toEqual({ code: 3, signal: null });
  });

  it('a signal is an error naming it', async () => {
    const answer = await run(node, ['-e', "process.kill(process.pid, 'SIGTERM')"], { detached: true });
    expect(answer.error?.signal).toBe('SIGTERM');
  });

  it('output past maxBuffer stops the child: ERR_CHILD_PROCESS_STDIO_MAXBUFFER', async () => {
    const answer = await run(node, ['-e', "process.stdout.write('x'.repeat(4096)); setInterval(() => {}, 1000);"], { detached: true, maxBuffer: 1024 });
    expect(answer.error?.code).toBe('ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
  });

  it('a command that is not there: the spawn\'s own error (ENOENT), no pid', async () => {
    const answer = await run(path.join(tempDir(), 'no-such-agy'), [], { detached: true });
    expect({ code: answer.error?.code, pid: answer.pid }).toEqual({ code: 'ENOENT', pid: undefined });
  });
});
