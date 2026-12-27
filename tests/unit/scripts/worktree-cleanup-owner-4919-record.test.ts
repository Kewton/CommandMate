/**
 * Issue #4919: what a worktree cleanup does with the PID file of the Issue (`~/.commandmate/pids/N.pid`).
 *
 * The number in it may be another process's by now, and `commandmate stop --issue N` goes by the number alone
 * when it cannot compare the start. So the cleanup compares it itself, and calls the CLI only when the recorded
 * start is that of the process that runs. The CLI is a fake that does what each row says, and it ends a process
 * without a signal: any signal in these rows came from the cleanup.
 *
 * @vitest-environment node
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { PidManager } from '@/cli/utils/pid-manager';
import { getProcessStartTime } from '@/cli/utils/process-inspector';
import {
  CANNOT_HIDE_COMMANDMATE,
  SKIP_CLEANUP,
  TIMEOUT,
  endCueOf,
  inBoxEnv,
  isRunning,
  makeCleanupBox,
  observeCleanup,
  recordOf,
  start,
  startTimeOf,
  startUncollected,
  writeRecord,
  type CleanupBox,
  type CleanupOptions,
  type ProcSpec,
} from './stop-owner-4919-helpers';
import { NOT_SAFE, SAFE, SAYS, type Answer } from './worktree-cleanup-owner-4919.oracle';

vi.setConfig({ testTimeout: TIMEOUT });

const CALL = 'stop --issue N';
const ANOTHER_START = 'Thu Jan  1 00:00:00 1970';
/** What the CLI does when all goes well. */
const stops = (pid: number): CleanupOptions['cli'] => ({ ends: pid, removes: true, exit: 0 });

/** The server of a record: it runs from the directory of the package, as `commandmate start --issue N` has it. */
const server = async (box: CleanupBox, more: Partial<ProcSpec> = {}): Promise<number> =>
  (await start(box, 'server', { cwd: box.there, endsOn: endCueOf(box), ...more })).pid;

type Fields = Record<string, unknown>;
const fieldsOf = (box: CleanupBox, pid: number, more: Fields = {}): Fields => ({
  pid, version: '0.0.0', port: box.port, bind: '127.0.0.1', protocol: 'http', auth: false, startTime: startTimeOf(box, pid), ...more,
});
/** The form of today: the number, and the whole of it as JSON on the second line. */
const twoLines = (box: CleanupBox, pid: number, more: Fields = {}): string => `${pid}\n${JSON.stringify(fieldsOf(box, pid, more))}\n`;

interface Told {
  /** What to do is said, with the path of the record, for a record that is still there. */
  wayOut?: 'the record stays' | 'the record is gone';
}

/** One row. `wayOut` is compared together with the answer, so that a red row shows both. */
async function expectRow(box: CleanupBox, options: Omit<CleanupOptions, 'on3000'>, expected: Answer & Told, pid?: number): Promise<string> {
  const { answer, screen } = await observeCleanup(box, { on3000: 'nobody', ...options });
  const told: Told = {};
  const has = (value: number | null): boolean => new RegExp(`\\b${value}\\b`).test(screen);
  const words = SAYS.aPersonChecks.test(screen) && SAYS.runAgain.test(screen);
  if (expected.wayOut === 'the record stays') {
    const names = screen.includes(recordOf(box)) && (pid === undefined || has(pid));
    if (words && names && SAYS.removeTheRecord.test(screen)) told.wayOut = expected.wayOut;
  } else if (expected.wayOut === 'the record is gone') {
    if (words && SAYS.recordIsGone.test(screen) && has(pid!) && has(box.port)) told.wayOut = expected.wayOut;
  }
  expect({ ...answer, ...told }).toEqual(expected);
  return screen;
}

const REFUSED: Answer & Told = { ...NOT_SAFE, alive: ['server'], record: 'kept' };
const STAYS: Answer & Told = { ...REFUSED, wayOut: 'the record stays' };

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the record is of the process that runs', () => {
  it('no record: the CLI is not called', async () => {
    await expectRow(await makeCleanupBox(), {}, SAFE);
  });

  it('the CLI is called, ends it and removes the record', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid));
    await expectRow(box, { cli: stops(pid) }, { ...SAFE, called: [CALL], record: 'removed' });
  });

  it('the same for a record that is JSON only', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, JSON.stringify(fieldsOf(box, pid)));
    await expectRow(box, { cli: stops(pid) }, { ...SAFE, called: [CALL], record: 'removed' });
  });

  it('the same for a record that the code of the CLI wrote, with the start it read', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    fs.mkdirSync(path.dirname(recordOf(box)), { recursive: true });
    const written = inBoxEnv(box, () => {
      const startTime = getProcessStartTime(pid);
      if (startTime === null) throw new Error(`the start of ${pid} could not be read`);
      return new PidManager(recordOf(box)).writeState({ pid, version: '0.0.0', port: box.port!, bind: '127.0.0.1', protocol: 'http', auth: false, startTime });
    });
    expect(written).toBe(true);
    await expectRow(box, { cli: stops(pid) }, { ...SAFE, called: [CALL], record: 'removed' });
  });

  it('the CLI fails', async () => {
    const box = await makeCleanupBox();
    writeRecord(box, twoLines(box, await server(box)));
    await expectRow(box, { cli: { exit: 4 } }, { ...REFUSED, called: [CALL] });
  });

  it('the CLI says it is done, and the record is still there', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid));
    await expectRow(box, { cli: { ends: pid } }, { ...REFUSED, alive: [], called: [CALL] });
  });

  it.skipIf(CANNOT_HIDE_COMMANDMATE)('there is no commandmate (needs a machine without a real one on the system path)', async () => {
    const box = await makeCleanupBox();
    writeRecord(box, twoLines(box, await server(box)));
    fs.rmSync(path.join(box.bin, 'commandmate'));
    await expectRow(box, {}, REFUSED);
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the CLI removed the record, and that is not taken for a stop', () => {
  const GONE: Answer & Told = { ...NOT_SAFE, called: [CALL], record: 'removed', wayOut: 'the record is gone' };

  it('the process still runs', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid));
    await expectRow(box, { cli: { removes: true } }, { ...GONE, alive: ['server'] }, pid);
  });

  it('the process ended, and its group still runs', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box, { child: { cwd: box.there } });
    writeRecord(box, twoLines(box, pid));
    await expectRow(box, { cli: stops(pid) }, { ...GONE, alive: ['child'] }, pid);
  });

  it('the CLI fails after it', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid));
    await expectRow(box, { cli: { ...stops(pid), exit: 4 } }, GONE, pid);
  });

  it('the list of processes cannot be read after it', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid));
    await expectRow(box, { cli: stops(pid), env: { PS_LIST: 'fails-after-cli' } }, GONE, pid);
  });

  it('control: one that ended and only waits to be collected is stopped', async () => {
    const box = await makeCleanupBox();
    const { pid } = await startUncollected(box, 'server', { cwd: box.there, endsOn: endCueOf(box) });
    writeRecord(box, twoLines(box, pid));
    await expectRow(box, { cli: stops(pid) }, { ...SAFE, called: [CALL], record: 'removed' });
    // It is there, or this row would be the ordinary one.
    expect(spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()).toMatch(/^Z/);
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the record is not known to be of the process that runs', () => {
  it('the number is used again', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid, { startTime: ANOTHER_START }));
    await expectRow(box, { cli: stops(pid) }, STAYS, pid);
  });

  it('the number is used again, and the server of the worktree is on its port: that one is stopped', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid, { startTime: ANOTHER_START }));
    await start(box, 'ours', { cwd: box.work, listen: box.port! });
    await expectRow(box, { cli: stops(pid) }, { ...REFUSED, signals: ['TERM ours'] });
  });

  it.each<[string, (box: CleanupBox, pid: number) => string]>([
    ['the number alone', (_box, pid) => `${pid}\n`],
    ['no such field', (box, pid) => twoLines(box, pid, { startTime: undefined })],
    ['an empty field', (box, pid) => twoLines(box, pid, { startTime: '' })],
    [
      'JSON that is cut off after it',
      (box, pid) => `${pid}\n{"pid":${pid},"port":${box.port},"startTime":${JSON.stringify(startTimeOf(box, pid))},"vers`,
    ],
  ])('the start was not recorded: %s', async (_label, text) => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, text(box, pid));
    await expectRow(box, { cli: stops(pid) }, STAYS, pid);
  });

  it.each(['fails', 'empty'])('the start of now cannot be read: ps %s', async (how) => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid));
    await expectRow(box, { cli: stops(pid), env: { PS_START: how } }, REFUSED);
  });

  it('the process ended, and a group of its number still runs', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box, { child: { cwd: box.there } });
    writeRecord(box, twoLines(box, pid));
    fs.writeFileSync(endCueOf(box), '');
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5_000 });
    await expectRow(box, { cli: stops(pid) }, { ...REFUSED, alive: ['child'] });
  });

  /** The number of a process that ended, with nobody in a group of that number. */
  const endedRecord = (box: CleanupBox): string => {
    const { pid } = spawnSync('/usr/bin/true');
    return `${pid}\n${JSON.stringify({ pid, port: box.port, startTime: ANOTHER_START })}\n`;
  };

  it('nobody has the number: the record is old, stays, and is shown', async () => {
    const box = await makeCleanupBox();
    writeRecord(box, endedRecord(box));
    const { answer, screen } = await observeCleanup(box, { on3000: 'nobody' });
    expect({ ...answer, path: screen.includes(recordOf(box)), old: SAYS.oldRecord.test(screen) }).toEqual({
      ...SAFE, record: 'kept', path: true, old: true,
    });
  });

  it('nobody seems to have the number, and the list of processes cannot be read', async () => {
    const box = await makeCleanupBox();
    writeRecord(box, endedRecord(box));
    await expectRow(box, { env: { PS_LIST: 'fails' } }, { ...NOT_SAFE, record: 'kept' });
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: a record that names nobody for sure', () => {
  /** The start of process 1 is the right one: only the number is to be refused. */
  it.each<[string, (box: CleanupBox) => string]>([
    ['it is empty', () => ''],
    ['it is no number and no JSON', () => 'not a record\n'],
    ['the number is 0', (box) => `0\n${JSON.stringify({ pid: 0, port: box.port, startTime: ANOTHER_START })}\n`],
    ['the number is 1', (box) => twoLines(box, 1)],
  ])('%s', async (_label, text) => {
    const box = await makeCleanupBox();
    writeRecord(box, text(box));
    await expectRow(box, {}, { ...NOT_SAFE, record: 'kept', wayOut: 'the record stays' });
  });

  it('its two lines have different numbers', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    const { pid: other } = await start(box, 'other', { cwd: box.there });
    writeRecord(box, `${pid}\n${JSON.stringify(fieldsOf(box, pid, { pid: other }))}\n`);
    await expectRow(box, { cli: stops(pid) }, { ...STAYS, alive: ['other', 'server'] });
  });

  it.skipIf(process.getuid?.() === 0)('it may not be read (root may read everything)', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid));
    fs.chmodSync(recordOf(box), 0o000);
    await expectRow(box, { cli: stops(pid) }, STAYS);
  });

  it.skipIf(process.getuid?.() === 0)('its directory may not be opened, so whether there is one is not known (root may open everything)', async () => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid));
    const dir = path.dirname(recordOf(box));
    fs.chmodSync(dir, 0o000);
    try {
      // `none`: the test cannot see it either.
      const screen = await expectRow(box, { cli: stops(pid) }, { ...NOT_SAFE, alive: ['server'], record: 'none' });
      expect(screen).toContain(dir);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    expect(fs.existsSync(recordOf(box))).toBe(true);
  });

  it('control: that the worktree must not be removed is not taken for the advice to remove the record', async () => {
    const { screen } = await observeCleanup(await makeCleanupBox(), { on3000: 'fails' });
    expect(screen).toMatch(SAYS.worktreeStays);
    expect(screen).not.toMatch(SAYS.removeTheRecord);
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the port in the record', () => {
  // Only written in the record: nobody listens there.
  it.each<[string, (box: CleanupBox) => number | undefined]>([
    ['3000', () => 3000],
    ['60301', () => 60301],
    ['3101', () => 3101],
    ['the port of another Issue', (box) => box.port! + 1],
    ['none', () => undefined],
  ])('%s: the CLI is not called', async (_label, port) => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid, { port: port(box) }));
    const screen = await expectRow(box, { cli: stops(pid) }, REFUSED);
    const why = port(box) === undefined ? SAYS.noPortInTheRecord : new RegExp(`\\b${port(box)}\\b`);
    expect(screen.split('\n').filter((line) => line.startsWith('ERROR') && why.test(line))).not.toEqual([]);
  });

  it.each<[string, (box: CleanupBox) => number]>([
    ['the port of the Issue', (box) => box.port!],
    ['3001', () => 3001],
    ['3100', () => 3100],
  ])('%s: the CLI is called', async (_label, port) => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    writeRecord(box, twoLines(box, pid, { port: port(box) }));
    await expectRow(box, { cli: stops(pid) }, { ...SAFE, called: [CALL], record: 'removed' });
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: a second record of the Issue', () => {
  it.each<[string, (box: CleanupBox) => string]>([
    ['in the directory it is run from', (box) => box.here],
    ['in the worktree', (box) => box.work],
  ])('%s: the CLI is not called, and both stay', async (_label, place) => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    const second = path.join(place(box), 'pids', `${box.issue}.pid`);
    writeRecord(box, twoLines(box, pid));
    writeRecord(box, twoLines(box, pid), second);
    await expectRow(box, { cli: stops(pid) }, REFUSED);
    expect(fs.existsSync(second)).toBe(true);
  });

  // The only record there is: overlooked, it would read as "no server".
  it.each<[string, (box: CleanupBox) => { record: string; cwd: string }]>([
    ['in the checkout, and the cleanup is run from below it', (box) => ({ record: box.here, cwd: path.join(box.here, 'scripts') })],
    ['in another directory, and the cleanup is run from there', (box) => ({ record: box.there, cwd: box.there })],
  ])('%s: the CLI is not called, and it stays', async (_label, places) => {
    const box = await makeCleanupBox();
    const pid = await server(box);
    const { record, cwd } = places(box);
    const file = path.join(record, 'pids', `${box.issue}.pid`);
    writeRecord(box, twoLines(box, pid), file);
    const screen = await expectRow(box, { cli: stops(pid), cwd }, { ...NOT_SAFE, alive: ['server'], record: 'none' });
    expect(screen).toContain(file);
    expect(fs.existsSync(file)).toBe(true);
  });
});
