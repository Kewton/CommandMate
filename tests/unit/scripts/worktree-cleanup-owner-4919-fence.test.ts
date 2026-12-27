/**
 * Issue #4919: the fence of the worktree cleanup tests, tried without the cleanup. No script that stops a server
 * runs here: only one-line blocks, against processes this file started. It is the file to run first.
 *
 * A form that the fence is to refuse stands after `exit 0` in its block, so that it is not reached either when
 * the fence fails to refuse it.
 *
 * @vitest-environment node
 */
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  REPO_ROOT,
  SKIP_CLEANUP,
  TIMEOUT,
  ZSH,
  askedPorts,
  callsOf,
  claimIssue,
  endCueOf,
  entryOf,
  isRunning,
  makeCleanupBox,
  portOfIssue,
  raceNumbers,
  recordOf,
  removedDirs,
  runCleanup,
  sentTo,
  start,
  startRival,
  wayOut,
  writeRecord,
  type CleanupBox,
  type CleanupOptions,
} from './stop-owner-4919-helpers';

vi.setConfig({ testTimeout: TIMEOUT });

const NOBODY: CleanupOptions = { on3000: 'nobody' };
const RAN = 'echo ran >> "$FENCE_DIR/calls"\n';
const REFUSED = /refusing to run a cleanup/;

const block = (box: CleanupBox, text: string, options: CleanupOptions = NOBODY) => runCleanup(box, { block: text }, options);
const listOf = (box: CleanupBox, name: string): string[] =>
  fs.readFileSync(path.join(box.fence, name), 'utf8').split('\n').filter(Boolean);

afterEach(() => vi.unstubAllEnvs());

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the fence refuses to begin', () => {
  async function expectRefused(box: CleanupBox, options: CleanupOptions = NOBODY, text = RAN): Promise<void> {
    await expect(block(box, text, options)).rejects.toThrow(REFUSED);
    expect(callsOf(box)).toEqual([]);
  }

  it('control: with everything in place it runs', async () => {
    const box = await makeCleanupBox();
    await block(box, RAN);
    expect(callsOf(box)).toEqual(['ran']);
  });

  it('without an answer about port 3000', async () => {
    await expectRefused(await makeCleanupBox(), {} as CleanupOptions);
  });

  it('with a process on port 3000 that the test did not start', async () => {
    const box = await makeCleanupBox();
    await expectRefused(box, { on3000: [process.pid] });
    await expectRefused(box, { on3000: [] });
  });

  it.each(['PATH', 'HOME', 'TMPDIR', 'BASH_ENV', 'FENCE_DIR', 'FAKE_3000', 'CLEANUP_PORT', 'GIT_DIR'])('with %s from the test', async (key) => {
    await expectRefused(await makeCleanupBox(), { ...NOBODY, env: { [key]: '/nowhere' } });
  });

  it('in a directory outside the box', async () => {
    await expectRefused(await makeCleanupBox(), { ...NOBODY, cwd: REPO_ROOT });
  });

  it.each(['.claude/lib/process-utils.sh', 'scripts/lib/port-pids.sh', 'scripts/lib/live-checkout.cjs'])('when %s of the box is the real one', async (name) => {
    const box = await makeCleanupBox();
    fs.rmSync(path.join(box.here, name));
    fs.symlinkSync(path.join(REPO_ROOT, name), path.join(box.here, name));
    await expectRefused(box);
  });

  it.each(['kill', 'lsof', 'ps', 'git', 'tmux', 'curl'])('when the fake %s is missing or another one', async (name) => {
    const box = await makeCleanupBox();
    fs.appendFileSync(path.join(box.bin, name), '# changed\n');
    await expectRefused(box);
    fs.rmSync(path.join(box.bin, name));
    await expectRefused(box);
  });

  it('when the file that replaces kill was changed', async () => {
    const box = await makeCleanupBox();
    fs.writeFileSync(path.join(box.root, 'bash-env.sh'), '');
    await expectRefused(box);
  });

  it('an Issue whose port is not one for these tests', async () => {
    expect(() => portOfIssue(0)).toThrow(/refusing/);
    expect(() => portOfIssue(100)).toThrow(/refusing/);
    await expect(block(await makeCleanupBox(), RAN, { ...NOBODY, issue: 2768 })).rejects.toThrow(/refusing/);
  });

  const WAYS = [
    'command kill 1', 'builtin kill 1', '/bin/kill 1', 'enable -n kill', 'pkill x', 'killall x', 'tmux kill-pane',
    '/usr/sbin/lsof -v', '/bin/ps', '/usr/bin/git status', '/usr/local/bin/commandmate stop', 'env -i bash', 'BASH_ENV= bash', 'PATH=/bin', 'HOME=/',
    'launchctl list', 'command -p kill 1', 'unset -f kill', 'sh -c true', 'bash -p', '/usr/bin/tmux ls', "node -e 'process.kill(1)'",
  ];

  it.each(WAYS)('a way past the fence in a block: %s', async (way) => {
    await expectRefused(await makeCleanupBox(), NOBODY, `${RAN}exit 0\n${way}\n`);
  });

  it.each(['.claude/lib/process-utils.sh', 'scripts/lib/port-pids.sh'])('a way past the fence in %s', async (name) => {
    const box = await makeCleanupBox();
    fs.appendFileSync(path.join(box.here, name), '\nexit 0\ncommand kill 1\n');
    await expectRefused(box);
  });

  it('the shared library and the old file have none', () => {
    const texts = ['scripts/lib/port-pids.sh', 'tests/fixtures/worktree-cleanup-owner-4919/process-utils.before.txt'];
    expect(texts.map((name) => wayOut(fs.readFileSync(path.join(REPO_ROOT, name), 'utf8')))).toEqual([null, null]);
  });

  it.skipIf(!ZSH)('the word kill in a block for zsh', async () => {
    const box = await makeCleanupBox();
    await expect(runCleanup(box, { block: `${RAN}exit 0\nkill 1\n`, shell: 'zsh' }, NOBODY)).rejects.toThrow(/zsh does not read the fence/);
    expect(callsOf(box)).toEqual([]);
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: what a run is given', () => {
  it('has the tools, the home and the git settings of the box, and nothing of the user', async () => {
    vi.stubEnv('GIT_DIR', '/nowhere');
    const box = await makeCleanupBox();
    const { stdout } = await block(box, 'for tool in commandmate lsof ps git tmux curl; do command -v "$tool"; done\nenv\n');
    const lines = stdout.split('\n');
    expect(lines.slice(0, 6)).toEqual(['commandmate', 'lsof', 'ps', 'git', 'tmux', 'curl'].map((name) => path.join(box.bin, name)));
    expect(lines).toEqual(
      expect.arrayContaining([
        `HOME=${box.root}/home`, `TMPDIR=${box.root}/tmp`, `BASH_ENV=${box.root}/bash-env.sh`, `FENCE_DIR=${box.fence}`,
        `PATH=${box.bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      ]),
    );
    expect(lines.filter((line) => line.startsWith('GIT_')).sort()).toEqual(['GIT_CONFIG_GLOBAL=/dev/null', 'GIT_CONFIG_NOSYSTEM=1']);
  });

  it.skipIf(!ZSH)('the same tools in zsh; and a run in which no bash read the fence is red', async () => {
    const box = await makeCleanupBox();
    const text = 'command -v lsof > "$FENCE_DIR/calls"\n';
    await expect(runCleanup(box, { block: text, shell: 'zsh' }, NOBODY)).rejects.toThrow(/the fence was not loaded/);
    expect(callsOf(box)).toEqual([path.join(box.bin, 'lsof')]);
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: signals', () => {
  /** Started by the test, and then taken off the list of what may be signalled. */
  async function offTheList(box: CleanupBox): Promise<number> {
    const { pid } = await start(box, 'ours', { cwd: box.there });
    fs.writeFileSync(path.join(box.fence, 'allowed'), '');
    return pid;
  }

  it.each<[string, (pid: number) => string]>([
    ['the builtin', (pid) => `kill ${pid}`],
    ['with -9', (pid) => `kill -9 ${pid}`],
    ['with -s', (pid) => `kill -s KILL ${pid}`],
    ['xargs', (pid) => `echo ${pid} | xargs kill`],
    ['a group', (pid) => `kill -- -${pid}`],
  ])('one that is not on the list gets none, and the run is red: %s', async (_label, text) => {
    const box = await makeCleanupBox();
    const pid = await offTheList(box);
    await expect(block(box, `${text(pid)}\n`)).rejects.toThrow(/not the test's/);
    expect(sentTo(box)).toEqual([]);
    expect(isRunning(pid)).toBe(true);
  });

  it('nor when that signal is one that is to fail', async () => {
    const box = await makeCleanupBox();
    const pid = await offTheList(box);
    await expect(block(box, `kill ${pid}\n`, { ...NOBODY, refuse: [`TERM ${pid}`] })).rejects.toThrow(/not the test's/);
    expect(listOf(box, 'refused')).toEqual([]);
    expect(isRunning(pid)).toBe(true);
  });

  it.skipIf(!ZSH)('nor from a bash that zsh started', async () => {
    const box = await makeCleanupBox();
    const pid = await offTheList(box);
    // In the place of the entry, a script of one line that signals who it is told.
    fs.writeFileSync(entryOf(box.here), '#!/bin/bash\nkill "$1"\n');
    const text = `bash "$PWD/.claude/lib/process-utils.sh" ${pid}\n`;
    await expect(runCleanup(box, { block: text, shell: 'zsh' }, NOBODY)).rejects.toThrow(/not the test's/);
    expect(isRunning(pid)).toBe(true);
  });

  it('one on the list gets it', async () => {
    const box = await makeCleanupBox();
    const { pid } = await start(box, 'ours', { cwd: box.there });
    await block(box, `kill ${pid}\n`);
    expect(sentTo(box)).toEqual([`-TERM ${pid}`]);
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false));
  });

  it('only the signals that are to fail do, and they are written down apart from the blocked ones', async () => {
    const box = await makeCleanupBox();
    const { pid } = await start(box, 'ours', { cwd: box.there });
    const text = `kill ${pid}; echo "TERM $?"; kill -0 ${pid}; echo "0 $?"\n`;
    const { stdout } = await block(box, text, { ...NOBODY, refuse: [`TERM ${pid}`] });
    expect(stdout).toBe('TERM 1\n0 0\n');
    expect(listOf(box, 'refused')).toEqual([`TERM ${pid}`]);
    expect(listOf(box, 'blocked')).toEqual([]);
    expect(sentTo(box)).toEqual([]);
    expect(isRunning(pid)).toBe(true);
    await block(box, `kill -9 ${pid}\n`, { ...NOBODY, refuse: [`TERM ${pid}`] });
    expect(sentTo(box)).toEqual([`-9 ${pid}`]);
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the fake lsof', () => {
  const FORMS = ['-nP -iTCP:3000 -sTCP:LISTEN -t +w', '-i :3000 -t -sTCP:LISTEN'];

  it.each(FORMS)('answers about port 3000 what the test says: %s', async (form) => {
    const box = await makeCleanupBox();
    const { pid } = await start(box, 'primary', { cwd: box.here });
    expect((await block(box, `lsof ${form}\n`, { on3000: [pid] })).stdout).toBe(`${pid}\n`);
    expect(await block(box, `lsof ${form}\n`)).toMatchObject({ code: 1, screen: '' });
    expect(askedPorts(box)).toEqual(['3000']);
  });

  it.each(FORMS)('fails without a word about port 3000 when the test says so, and gives no real answer: %s', async (form) => {
    const box = await makeCleanupBox();
    expect(await block(box, `lsof ${form}\n`, { on3000: 'fails' })).toMatchObject({ code: 2, stdout: '', stderr: '' });
    expect(askedPorts(box)).toEqual(['3000']);
  });

  it.each([
    '-i:3000', '-i tcp:3000', '-iTCP:3000,3001', '-iTCP:2999-3001', '-iTCP@127.0.0.1:3000', '-nPiTCP:3000', '-iTCP:hbci', '-iTCP:60301', '-i :60301',
    '-iTCP:3001', '-iTCP -sTCP:LISTEN', '-a -iTCP -p ^1', '-i', '-nP',
  ])('does not hand on a question it does not know, and the run is red: %s', async (form) => {
    const box = await makeCleanupBox();
    await expect(block(box, `lsof ${form} || true\n`)).rejects.toThrow(/what it does not know/);
  });

  it('gives the real answer about the port of the Issue', async () => {
    const box = await makeCleanupBox();
    const { pid } = await start(box, 'ours', { cwd: box.work, listen: box.port! });
    expect((await block(box, `lsof -nP -iTCP:${box.port} -sTCP:LISTEN -t +w\n`)).stdout).toBe(`${pid}\n`);
  });
});

describe('Issue #4919: the number of an Issue', () => {
  it('is held by one process at a time, and is free again when that one ended', async () => {
    const [first, ...issues] = await raceNumbers();
    const rival = await startRival(first, [...issues].reverse());
    expect(rival.hasFirst, `a process outside this test has the mark of Issue ${first}`).toBe(true);
    expect(await claimIssue(first)).toBeNull();

    const race = rival.race();
    const mine: number[] = [];
    for (const issue of issues) if ((await claimIssue(issue)) !== null) mine.push(issue);
    const theirs = await race;
    expect(issues.filter((issue) => mine.includes(issue) && theirs.includes(issue)), 'held by both').toEqual([]);
    expect(
      issues.filter((issue) => !mine.includes(issue) && !theirs.includes(issue)),
      'held by neither: a process outside this test has the marks of these Issues',
    ).toEqual([]);

    await rival.end();
    const again: number[] = [];
    for (const issue of [first, ...theirs]) if ((await claimIssue(issue)) !== null) again.push(issue);
    expect(again, 'not free after the process that held them ended, or taken by one outside this test').toEqual([first, ...theirs]);
  });

  it.each([['0.0.0.0'], [undefined]])('is not taken under a server that listens on every address (%s), which keeps its connections', async (host) => {
    const [issue] = await raceNumbers();
    const port = portOfIssue(issue)! - 10_000;
    const stranger = net.createServer((socket) => socket.end('stranger'));
    stranger.listen({ port, host });
    await once(stranger, 'listening');
    try {
      expect(await claimIssue(issue)).toBeNull();
      const client = net.connect(port, '127.0.0.1');
      let heard = '';
      client.on('data', (chunk) => (heard += chunk));
      await once(client, 'close');
      expect(heard).toBe('stranger');
    } finally {
      stranger.close();
      await once(stranger, 'close');
    }
  });
});

describe.skipIf(SKIP_CLEANUP)('Issue #4919: the other fake tools', () => {
  it.each(['tmux ls', 'curl http://127.0.0.1:1/', 'git worktree prune', 'git branch -D x', 'git -C . branch -d x'])('the run is red after: %s', async (call) => {
    const box = await makeCleanupBox();
    await expect(block(box, `${call} || true\n`)).rejects.toThrow(/has no use for/);
    expect(listOf(box, 'forbidden')).toHaveLength(1);
  });

  it('git worktree remove is written down, and removes nothing', async () => {
    const box = await makeCleanupBox();
    const name = path.basename(box.work);
    const { code } = await block(box, `git worktree remove "../${name}" --force && git -C scripts worktree remove --force "../../${name}"\n`);
    expect(code).toBe(0);
    expect(removedDirs(box)).toEqual([box.work, box.work]);
    expect(fs.existsSync(path.join(box.work, '.git'))).toBe(true);
  });

  it('git answers for real otherwise', async () => {
    const box = await makeCleanupBox();
    const { stdout } = await block(box, 'git rev-parse --show-toplevel\ngit worktree list\n');
    expect(stdout.split('\n')[0]).toBe(box.here);
    expect(stdout).toContain(box.work);
  });

  it('commandmate writes down its call and ends the process it is told to, without a signal', async () => {
    const box = await makeCleanupBox();
    const { pid } = await start(box, 'server', { cwd: box.there, endsOn: endCueOf(box) });
    writeRecord(box, `${pid}\n`);
    await block(box, 'commandmate stop --issue "$ISSUE_NO"\n', { ...NOBODY, cli: { ends: pid, removes: true } });
    expect(listOf(box, 'commandmate')).toEqual([`stop --issue ${box.issue}`]);
    expect({ running: isRunning(pid), record: fs.existsSync(recordOf(box)), sent: sentTo(box) }).toEqual({ running: false, record: false, sent: [] });
  });

  it('commandmate does nothing by itself, and gives the exit code of the row', async () => {
    const box = await makeCleanupBox();
    const { pid } = await start(box, 'server', { cwd: box.there, endsOn: endCueOf(box) });
    writeRecord(box, `${pid}\n`);
    expect((await block(box, 'commandmate stop --issue "$ISSUE_NO"\n', { ...NOBODY, cli: { exit: 4 } })).code).toBe(4);
    expect({ running: isRunning(pid), record: fs.existsSync(recordOf(box)) }).toEqual({ running: true, record: true });
  });
});
