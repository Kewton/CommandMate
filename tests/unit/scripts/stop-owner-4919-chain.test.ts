/**
 * Issue #4919: around the table of stop-owner-4919.test.ts — the fence itself, the default port, what a
 * restart does after a stop that refused, the ways into one checkout, and PM2, which stays as it was.
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  FENCE_MATCH,
  FENCE_MATCH_NUMBER_ONLY,
  SCENES,
  SKIP,
  TIMEOUT,
  addPm2,
  aliveNames,
  callsOf,
  endFixtures,
  fixtureOf,
  freePort,
  makeBox,
  mutate,
  pidAlive,
  pidFileOf,
  runIn,
  sentTo,
  signalledNames,
  start,
  writePidFile,
} from './stop-owner-4919-helpers';

vi.setConfig({ testTimeout: TIMEOUT });

const STOPS = ['stop.sh', 'stop-server.sh'];

describe.skipIf(SKIP)('Issue #4919: the fence of these tests', () => {
  it.each([
    ['the builtin', 'kill "$TARGET"'],
    ['xargs', 'echo "$TARGET" | xargs kill -9'],
    ['a group', 'kill -- -"$TARGET"'],
  ])('a signal to a process that is not on the list is not sent, and is red: %s', async (_label, command) => {
    const box = makeBox();
    const { pid } = await start(box, 'ours', { cwd: box.here });
    fs.writeFileSync(path.join(box.fence, 'allowed'), '');
    await expect(runIn(box, command, { port: await freePort(), env: { TARGET: String(pid) } })).rejects.toThrow(/not the test's/);
    expect(pidAlive(pid)).toBe(true);
  });

  /** A listed number that a later process has by now: the same number, another start. */
  const ANOTHER_START = 'Thu Jan 1 00:00:00 1970';

  it.each([
    ['the builtin', 'kill "$TARGET"'],
    ['xargs', 'echo "$TARGET" | xargs kill -9'],
  ])('nor one to a process that has the number of a listed one by now: %s', async (_label, command) => {
    const box = makeBox();
    const { pid } = await start(box, 'ours', { cwd: box.here });
    fs.writeFileSync(path.join(box.fence, 'allowed'), `${pid} ${ANOTHER_START}\n`);
    await expect(runIn(box, command, { port: await freePort(), env: { TARGET: String(pid) } })).rejects.toThrow(/not the test's/);
    expect(pidAlive(pid)).toBe(true);
  });

  it('mutation: a fence that looks at the number only lets that one through', async () => {
    const box = makeBox();
    const { pid } = await start(box, 'ours', { cwd: box.here });
    fs.writeFileSync(path.join(box.fence, 'allowed'), `${pid} ${ANOTHER_START}\n`);
    const file = path.join(box.root, 'bash-env.sh');
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain(FENCE_MATCH);
    fs.writeFileSync(file, text.replaceAll(FENCE_MATCH, FENCE_MATCH_NUMBER_ONLY));
    await runIn(box, 'kill "$TARGET"', { port: await freePort(), env: { TARGET: String(pid) } });
    expect(sentTo(box)).toEqual([`-TERM ${pid}`]);
  });

  it('the clean-up passes such a process over, and ends its own', async () => {
    const box = makeBox();
    const { pid } = await start(box, 'ours', { cwd: box.here });
    endFixtures([{ pid, start: ANOTHER_START }]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(pidAlive(pid)).toBe(true);
    endFixtures([fixtureOf(pid)]);
    await vi.waitFor(() => expect(pidAlive(pid)).toBe(false));
  });

  it.each([3000, 60301, 0, NaN, 'default'] as const)('nothing runs for port %s', async (port) => {
    const box = makeBox();
    await expect(runIn(box, 'echo ran >> "$FENCE_DIR/calls"', { port })).rejects.toThrow(/refusing to run/);
    expect(callsOf(box)).toEqual([]);
  });
});

describe.skipIf(SKIP)('Issue #4919: a checkout without a .env, whose port is 3000', () => {
  it.each(STOPS)('%s leaves the server of another checkout there alone', async (script) => {
    const box = makeBox();
    const { pid } = await start(box, 'stranger', { cwd: box.there });
    const result = await runIn(box, `./scripts/${script}`, { port: 'default', fakeListener: pid });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`PID ${pid} runs from ${box.there}`);
    expect(sentTo(box)).toEqual([]);
  });
});

describe.skipIf(SKIP)('Issue #4919: no start after a stop that failed', () => {
  const RESTARTS = ['restart.sh', 'restart-nobuild.sh'];

  it.each(RESTARTS)('%s: another checkout is on the port', async (script) => {
    const box = makeBox();
    const { port } = await SCENES['2 a stranger on P, no file'](box);
    const result = await runIn(box, `./scripts/${script}`, { port });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(box.there);
    expect(callsOf(box)).toEqual([]);
    expect(sentTo(box)).toEqual([]);
  });

  it.each(RESTARTS)('%s: control, its own server is stopped and the start follows', async (script) => {
    const box = makeBox();
    const { port } = await SCENES['1 ours on P, named by the file'](box);
    await runIn(box, `./scripts/${script}`, { port });
    expect(await aliveNames(box)).toEqual([]);
    expect(callsOf(box)).toEqual(['npm start']);
  });

  it('restart.sh from another directory uses the scripts next to it', async () => {
    const box = makeBox();
    const { port } = await SCENES['1 ours on P, named by the file'](box);
    await runIn(box, `${box.here}/scripts/restart.sh`, { port, cwd: box.there });
    expect(await aliveNames(box)).toEqual([]);
    expect(callsOf(box)).toEqual(['npm start']);
  });
});

describe.skipIf(SKIP)('Issue #4919: the hints', () => {
  it('the printed "To stop" command stops the server on the other port', async () => {
    const box = makeBox();
    const { port, otherPort } = await SCENES['5 nobody on P, ours on Q'](box);
    const { stdout } = await runIn(box, './scripts/stop.sh', { port });
    const command = /^To stop it: +(CM_PORT=\d+ .*)$/m.exec(stdout)?.[1] ?? '';
    expect(command).toContain(`CM_PORT=${otherPort} `);
    expect((await runIn(box, command, { port })).code).toBe(0);
    expect(await aliveNames(box)).toEqual([]);
    expect(fs.existsSync(pidFileOf(box))).toBe(false);
  });

  it('a start that finds another checkout on the port says where it runs, and not to stop it', async () => {
    const box = makeBox();
    const { port } = await SCENES['2 a stranger on P, no file'](box);
    const { code, stdout } = await runIn(box, './scripts/start.sh --daemon', { port });
    expect(code).toBe(1);
    expect(stdout).toContain(`runs from ${box.there}`);
    expect(stdout).not.toContain('to stop it first');
  });

  it('a start that finds its own server on the port gives the command with the port', async () => {
    const box = makeBox();
    const { port } = await start(box, 'ours', { cwd: box.here, listen: 0 });
    const { code, stdout } = await runIn(box, './scripts/start.sh --daemon', { port });
    expect(code).toBe(1);
    expect(stdout).toContain(`Use CM_PORT=${port} ./scripts/stop-server.sh to stop it first`);
  });

  it('a start that finds the server of the PID file on another port gives that port', async () => {
    const box = makeBox();
    const { port, otherPort } = await SCENES['5 nobody on P, ours on Q'](box);
    const { code, stdout } = await runIn(box, './scripts/start.sh --daemon', { port, env: { CM_STOP_GRACE_SECONDS: '1' } });
    expect(code).toBe(1);
    expect(stdout).toContain(`Use CM_PORT=${otherPort} ./scripts/stop-server.sh to stop it first`);
  });

  it('build-and-start.sh has the same three lines as start.sh', () => {
    const hints = (name: string): string[] =>
      fs.readFileSync(path.join(makeBox().here, 'scripts', name), 'utf8').split('\n').map((line) => line.trim())
        .filter((line) => /^advise_|^echo "To stop:/.test(line));
    expect(hints('start.sh')).toHaveLength(3);
    expect(hints('build-and-start.sh')).toEqual(hints('start.sh'));
  });
});

describe.skipIf(SKIP)('Issue #4919: one checkout, by whatever path', () => {
  it.each(STOPS)('%s: both through a symlink', async (script) => {
    const box = makeBox();
    const link = path.join(box.root, 'link');
    fs.symlinkSync(box.here, link, 'dir');
    const { port } = await start(box, 'ours', { cwd: link, listen: 0 });
    expect((await runIn(box, `${link}/scripts/${script}`, { port, cwd: link })).code).toBe(0);
    expect(signalledNames(box)).toEqual(['ours']);
  });

  it.each(STOPS)('%s: in other letters, where the disk does not tell them apart', async (script) => {
    const box = makeBox();
    const shouted = path.join(box.root, 'REPO');
    if (!fs.existsSync(shouted)) return;
    const { port } = await start(box, 'ours', { cwd: shouted, listen: 0 });
    expect((await runIn(box, `${shouted}/scripts/${script}`, { port, cwd: shouted })).code).toBe(0);
    expect(signalledNames(box)).toEqual(['ours']);
  });
});

describe.skipIf(SKIP)('Issue #4919: what else a stop must hold', () => {
  it.each(STOPS)('%s: of the process group, only what runs from this checkout', async (script) => {
    const box = makeBox();
    writePidFile(box, (await start(box, 'parent', { cwd: box.here, child: { cwd: box.there } })).pid);
    expect((await runIn(box, `./scripts/${script}`, { port: await freePort() })).code).toBe(0);
    expect(signalledNames(box)).toEqual(['parent']);
    expect(await aliveNames(box)).toEqual(['child']);
  });

  it.each(STOPS)('%s: one that ignores SIGTERM gets SIGKILL', async (script) => {
    const box = makeBox();
    const { pid, port } = await start(box, 'ours', { cwd: box.here, listen: 0, ignoreTerm: true });
    expect((await runIn(box, `./scripts/${script}`, { port, env: { CM_STOP_GRACE_SECONDS: '1' } })).code).toBe(0);
    expect(sentTo(box)).toEqual([`-TERM ${pid}`, `-9 ${pid}`]);
    expect(await aliveNames(box)).toEqual([]);
  });

  it.each(STOPS)('%s: a kill that fails is not told as a stop, and the file stays', async (script) => {
    const box = makeBox();
    const { pid, port } = await start(box, 'ours', { cwd: box.here, listen: 0 });
    writePidFile(box, pid);
    // What another user's process answers: every signal is refused, and `kill -0` with it.
    fs.writeFileSync(path.join(box.bin, 'kill'), '#!/bin/bash\nexit 1\n');
    fs.appendFileSync(path.join(box.root, 'bash-env.sh'), 'kill() { return 1; }\n');
    const result = await runIn(box, `./scripts/${script}`, { port });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('✓');
    expect(fs.existsSync(pidFileOf(box))).toBe(true);
    expect(await aliveNames(box)).toEqual(['ours']);
  });

  it.each(STOPS)('%s: without node nothing is stopped, and it says so', async (script) => {
    const box = makeBox();
    const { port } = await start(box, 'ours', { cwd: box.here, listen: 0 });
    fs.rmSync(path.join(box.bin, 'node'));
    mutate(box, 'lib/port-pids.sh', 'command -v node ', 'command -v node-is-not-here ');
    const result = await runIn(box, `./scripts/${script}`, { port });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('node not found on PATH');
    expect(sentTo(box)).toEqual([]);
  });
});

// Pinned from the scripts before this change: the way through PM2 is not to move by a letter.
describe.skipIf(SKIP)('Issue #4919: PM2 is as it was', () => {
  it.each([
    ['stop.sh', 'commandmate online', ['pm2 list', 'pm2 stop commandmate'], 'Stopping CommandMate...\n✓ Application stopped\n'],
    ['stop.sh', '', ['pm2 list'], 'Stopping CommandMate...\nApplication is not running\n'],
    ['restart.sh', 'commandmate online', ['pm2 list', 'pm2 restart commandmate'], 'Restarting CommandMate...\n✓ Application restarted\n'],
    [
      'restart.sh',
      '',
      ['pm2 list', 'pm2 list', 'pm2 start npm --name commandmate -- start'],
      'Restarting CommandMate...\nApplication is not running, starting it...\nStarting CommandMate...\nUsing PM2...\n✓ Application started with PM2\n\n' +
        'Useful commands:\n  - View logs: pm2 logs commandmate\n  - Monitor: pm2 monit\n  - Status: pm2 status\n  - Stop: ./scripts/stop.sh\n\n' +
        'To enable auto-restart on system boot:\n  pm2 startup\n  pm2 save\n',
    ],
  ])('%s, pm2 list says "%s"', async (script, list, calls, stdout) => {
    const box = makeBox();
    addPm2(box, list);
    // A server of ours on the port, and in the file: PM2's way looks at neither.
    const { port } = await SCENES['1 ours on P, named by the file'](box);
    const result = await runIn(box, `./scripts/${script}`, { port });
    expect(callsOf(box)).toEqual(calls);
    expect(result).toMatchObject({ code: 0, stdout, stderr: '' });
    expect(sentTo(box)).toEqual([]);
    expect(fs.existsSync(pidFileOf(box))).toBe(true);
  });
});
