/**
 * S3' (Issue #4698 t5, rca-4698-r2 §2-3 2・§2-4; codex r2 P2-3): the state is "none" only when
 * its NAME is absent (`lstat` ENOENT). A name that is there but is not a regular file read
 * whole — a dangling link, a link to a good record, a directory, a FIFO — is `unreadable`
 * (35, a person's), and a FIFO does not hold the read. The CLI rows: 35 naming the file and
 * "tell a person", the fake agy 0 times; no state at all still runs.
 *
 * The negative control is fa83674db's read (`readFileSync`, ENOENT → none), written here:
 * the dangling link reads as no record.
 *
 * @vitest-environment node
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agyHeadlessStatePath, readAgyHeadlessState } from '@/lib/antigravity/headless-lock';
import { launchesOf, statePathOf } from '../../../helpers/agy-headless-fake';
import { env, headlessArgs, installHeadlessHarness, runAsk } from '../../cli/commands/ask-headless-harness-4698';

installHeadlessHarness();

/** fa83674db's read of the state (the negative control). */
function oldRead(file: string): 'none' | 'record' | 'unreadable' {
  try {
    fs.readFileSync(file, 'utf8');
    return 'record';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unreadable';
  }
}

const GOOD = `${JSON.stringify({ startedAt: Date.now() - 200_000, endedAt: Date.now() - 100_000 })}\n`;

function place(kind: 'dangling-link' | 'link-to-good' | 'dir' | 'fifo'): string {
  const file = statePathOf(env.lockRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (kind === 'dangling-link') fs.symlinkSync(path.join(env.lockRoot, 'nowhere'), file);
  if (kind === 'link-to-good') {
    const target = path.join(env.lockRoot, 'elsewhere.json');
    fs.writeFileSync(target, GOOD);
    fs.symlinkSync(target, file);
  }
  if (kind === 'dir') fs.mkdirSync(file);
  if (kind === 'fifo') {
    execFileSync('/usr/bin/mkfifo', [file]);
    // A reader that blocks on the FIFO (fa83674db's readFileSync) would hold this process for good:
    // another process opens it for writing after 2 s (non-blocking: with no reader it just ends), so
    // such a read returns late — and is red by its time — instead of hanging the run.
    const unblock = spawn(
      process.execPath,
      ['-e', `setTimeout(() => { try { require('fs').closeSync(require('fs').openSync(${JSON.stringify(file)}, require('fs').constants.O_WRONLY | require('fs').constants.O_NONBLOCK)); } catch {} }, 2000);`],
      { stdio: 'ignore' },
    );
    unblockers.push(unblock);
  }
  return file;
}

const unblockers: ChildProcess[] = [];
afterEach(() => {
  for (const child of unblockers.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
});

describe('readAgyHeadlessState: none only on the name\'s absence', () => {
  it('no name: none', () => {
    expect(agyHeadlessStatePath()).toBe(statePathOf(env.lockRoot));
    expect(readAgyHeadlessState()).toEqual({ kind: 'none' });
  });

  it('a regular file with a good record: record', () => {
    fs.mkdirSync(env.lockRoot, { recursive: true });
    fs.writeFileSync(statePathOf(env.lockRoot), GOOD);
    expect(readAgyHeadlessState().kind).toBe('record');
  });

  it.each(['dangling-link', 'link-to-good', 'dir', 'fifo'] as const)('%s: unreadable, at once', async (kind) => {
    place(kind);
    const started = performance.now();
    const read = await Promise.race([
      Promise.resolve().then(() => readAgyHeadlessState()),
      new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 5_000)),
    ]);
    expect(read).not.toBe('held');
    expect((read as { kind: string }).kind).toBe('unreadable');
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  it('negative control (red): fa83674db\'s read takes the dangling link for no record', () => {
    const file = place('dangling-link');
    expect(oldRead(file)).toBe('none');
    expect(readAgyHeadlessState().kind).toBe('unreadable');
  });
});

describe('the CLI: a state name that is not a regular file is 35 and a person\'s', () => {
  it.each(['dangling-link', 'link-to-good', 'dir'] as const)('%s: 35 "tell a person", agy 0 times', async (kind) => {
    const file = place(kind);
    const result = await runAsk(headlessArgs('summarize README.md'));
    expect(result.exit).toBe(35);
    expect(result.head).toMatch(new RegExp(`^Error \\[HEADLESS_BUSY\\]: The state file ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} cannot be trusted \\(it is not a regular file`));
    expect(result.head).toContain('Waiting does not clear this: do not retry; tell a person.');
    expect(launchesOf(env.ctrl)).toHaveLength(0);
  });

  it('no state at all: runs (none)', async () => {
    vi.setConfig({ testTimeout: 20_000 });
    const result = await runAsk(headlessArgs('summarize README.md'));
    expect(result.exit).toBe(0);
    expect(launchesOf(env.ctrl)).toHaveLength(1);
  });
});
