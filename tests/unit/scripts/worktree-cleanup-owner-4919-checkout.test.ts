/**
 * Issue #4919: which directory a cleanup takes for the worktree of the Issue, and what it does when that
 * directory is not one: nothing at all. No look at the ports, no call of the CLI, no signal.
 *
 * The PID file of an Issue has only its number for a name, so two clones side by side share it. That is why
 * going on after a refusal would stop the server of the other clone.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  SKIP_CLEANUP,
  TIMEOUT,
  askedPorts,
  endCueOf,
  gitInit,
  gitLink,
  installCleanup,
  makeCleanupBox,
  observeCleanup,
  start,
  startTimeOf,
  writeRecord,
  type CleanupBox,
  type CleanupOptions,
  type CleanupStep,
} from './stop-owner-4919-helpers';
import { NOT_SAFE, SAFE, type Answer } from './worktree-cleanup-owner-4919.oracle';

vi.setConfig({ testTimeout: TIMEOUT });

interface Expected extends Answer {
  /** The ports that were asked about. */
  asked: string[];
}

type RowOptions = { step?: Partial<{ entry: readonly string[]; from: string }> } & Omit<CleanupOptions, 'on3000'>;

const listener = (box: CleanupBox, cwd = box.work) => start(box, 'ours', { cwd, listen: box.port! });

async function expectRow(
  box: CleanupBox,
  expected: Expected,
  options: RowOptions = {},
): Promise<string> {
  const { step, ...rest } = options;
  const whole: CleanupStep = { entry: [String(box.issue)], ...step };
  const { answer, screen } = await observeCleanup(box, { on3000: 'nobody', ...rest }, whole);
  expect({ ...answer, asked: askedPorts(box) }).toEqual(expected);
  return screen;
}

/** The directory is refused, and the screen says which one that is. */
async function expectRefusedDirectory(box: CleanupBox, expected: Expected, options?: RowOptions): Promise<void> {
  expect(await expectRow(box, expected, options)).toContain(box.work);
}

const stopped = (box: CleanupBox): Expected => ({ ...SAFE, signals: ['TERM ours'], asked: ['3000', String(box.port)] });
const REFUSED: Expected = { ...NOT_SAFE, alive: ['ours'], asked: [] };

/** A record the CLI would be called for, of a server that is not in the worktree. */
async function goodRecord(box: CleanupBox): Promise<CleanupOptions['cli']> {
  const { pid } = await start(box, 'server', { cwd: box.there, endsOn: endCueOf(box) });
  writeRecord(box, `${pid}\n${JSON.stringify({ pid, port: box.port, startTime: startTimeOf(box, pid) })}\n`);
  return { ends: pid, removes: true };
}

/** The worktree belongs to another clone in the same directory. */
async function ofAnotherClone(): Promise<CleanupBox> {
  const box = await makeCleanupBox({ work: 'none' });
  const clone = path.join(box.root, 'another-clone');
  gitInit(box, clone);
  gitLink(box, clone, box.work);
  return box;
}

/** The name of the worktree leads to another linked worktree of the same repository. */
async function linkToAnotherWorktree(): Promise<CleanupBox> {
  const box = await makeCleanupBox({ work: 'none' });
  const kept = path.join(box.root, 'kept');
  gitLink(box, box.here, kept);
  fs.symlinkSync(kept, box.work, 'dir');
  return box;
}

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the directory is the worktree of the Issue', () => {
  it('a linked worktree: its server is stopped', async () => {
    const box = await makeCleanupBox();
    await listener(box);
    await expectRow(box, stopped(box));
  });

  it('reached through a symlink above it', async () => {
    const box = await makeCleanupBox();
    const link = path.join(box.root, 'link');
    fs.symlinkSync(box.root, link, 'dir');
    await listener(box);
    await expectRow(box, stopped(box), { step: { from: path.join(link, 'repo') } });
  });

  it('in other letters, where the disk does not tell them apart', async (ctx) => {
    const box = await makeCleanupBox();
    const shouted = path.join(box.root, path.basename(box.work).toUpperCase());
    if (!fs.existsSync(shouted)) return ctx.skip('this disk tells upper and lower case apart');
    await listener(box, shouted);
    await expectRow(box, stopped(box), { step: { from: path.join(box.root, 'REPO') } });
  });

  it.each<[string, (box: CleanupBox) => string]>([
    ['the checkout', (box) => box.here],
    ['a directory below it', (box) => path.join(box.here, 'scripts/lib')],
    ['another directory altogether', (box) => box.there],
  ])('run from %s', async (_label, cwd) => {
    const box = await makeCleanupBox();
    await listener(box);
    await expectRow(box, stopped(box), { cwd: cwd(box) });
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the directory is not a worktree of this checkout', () => {
  it('it is the main checkout, and the cleanup is run from a worktree of it', async () => {
    const box = await makeCleanupBox({ work: 'none' });
    const side = path.join(box.root, 'side');
    gitInit(box, box.work);
    gitLink(box, box.work, side);
    installCleanup(box, side);
    await listener(box);
    await expectRefusedDirectory(box, REFUSED, { step: { from: side }, cwd: side });
  });

  it('it is a worktree of another clone', async () => {
    const box = await ofAnotherClone();
    await listener(box);
    await expectRefusedDirectory(box, REFUSED);
  });

  it('the same, with a record: the CLI is not called either', async () => {
    const box = await ofAnotherClone();
    const cli = await goodRecord(box);
    await listener(box);
    await expectRefusedDirectory(box, { ...REFUSED, alive: ['ours', 'server'], record: 'kept' }, { cli });
  });

  it('it is another clone itself', async () => {
    const box = await makeCleanupBox({ work: 'none' });
    gitInit(box, box.work);
    await listener(box);
    await expectRefusedDirectory(box, REFUSED);
  });

  it('git does not say to which repository it belongs', async () => {
    const box = await makeCleanupBox();
    await listener(box);
    await expectRefusedDirectory(box, REFUSED, { env: { NO_COMMON_DIR: '1' } });
  });

  it('it is a symlink to the checkout', async () => {
    const box = await makeCleanupBox({ work: 'none' });
    fs.symlinkSync(box.here, box.work, 'dir');
    await listener(box);
    await expectRefusedDirectory(box, REFUSED);
  });

  it('it is a symlink to another worktree', async () => {
    const box = await linkToAnotherWorktree();
    await listener(box);
    await expectRefusedDirectory(box, REFUSED);
  });

  it('the same, with a record: the CLI is not called either', async () => {
    const box = await linkToAnotherWorktree();
    const cli = await goodRecord(box);
    await listener(box);
    await expectRefusedDirectory(box, { ...REFUSED, alive: ['ours', 'server'], record: 'kept' }, { cli });
  });

  it('it is where the cleanup itself is run from', async () => {
    const box = await makeCleanupBox();
    installCleanup(box, box.work);
    await listener(box);
    await expectRefusedDirectory(box, REFUSED, { step: { from: box.work }, cwd: box.work });
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: there is no such directory', () => {
  it('and no record: no port is looked at', async () => {
    await expectRow(await makeCleanupBox({ work: 'none' }), { ...SAFE, asked: [] });
  });

  it('and a record of a process that runs: the CLI is called', async () => {
    const box = await makeCleanupBox({ work: 'none' });
    const cli = await goodRecord(box);
    await expectRow(box, { ...SAFE, called: ['stop --issue N'], record: 'removed', asked: [] }, { cli });
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the number of the Issue', () => {
  it.each<[string, (box: CleanupBox) => string[]]>([
    ['empty', () => ['']],
    ['0', () => ['0']],
    ['-1', () => ['-1']],
    ['with zeros before it', (box) => [`00${box.issue}`]],
    ['12a', () => ['12a']],
    ['2147483648', () => ['2147483648']],
    ['missing', () => []],
    ['two of them', (box) => [String(box.issue), String(box.issue)]],
  ])('%s: refused, and nothing is looked at', async (_label, entry) => {
    const box = await makeCleanupBox();
    await listener(box);
    await expectRow(box, REFUSED, { step: { entry: entry(box) } });
  });

  it('10000 has no port of its own: only 3000 is looked at', async () => {
    await expectRow(await makeCleanupBox({ issue: 10_000 }), { ...SAFE, asked: ['3000'] });
  });
});
