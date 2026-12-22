/**
 * Issue #4919: what a stop does when a look fails, when only part of the server can be told, and when the PID
 * file is written again meanwhile. Same processes and same fence as the table (stop-owner-4919-helpers.ts).
 *
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  REPO_ROOT,
  SCENES,
  SKIP,
  TIMEOUT,
  aliveNames,
  callsOf,
  freePort,
  makeBox,
  mutate,
  pidFileOf,
  runIn,
  sentTo,
  signalledNames,
  start,
  unreadable,
  withoutLsof,
  writePidFile,
  type Box,
} from './stop-owner-4919-helpers';

vi.setConfig({ testTimeout: TIMEOUT });

const STOPS = ['stop.sh', 'stop-server.sh'];
const fileOf = (box: Box): string => fs.readFileSync(pidFileOf(box), 'utf8');

describe.skipIf(SKIP).each(STOPS)('Issue #4919: a look that fails is not "nobody" (%s)', (script) => {
  // A warning may be about the very table that was asked for, and lsof has no answer that proves "nobody".
  it.each(['port/message', 'port/silent', 'port/warning', 'ports/message', 'ports/silent', 'ports/warning'])('%s: nothing is stopped, and the file stays', async (how) => {
    const box = makeBox();
    const { port } = await SCENES['8 nobody on P, the file names ours on no port'](box);
    const before = fileOf(box);
    const result = await runIn(box, `./scripts/${script}`, { port, env: { FAIL_PORTS: how } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('ERROR: Nothing was stopped');
    expect(sentTo(box)).toEqual([]);
    expect(fileOf(box)).toBe(before);
  });

  it('a warning with a PID: nothing is stopped, the file stays, and the warning is shown', async () => {
    const box = makeBox();
    const { port } = await SCENES['1 ours on P, named by the file'](box);
    const before = fileOf(box);
    const result = await runIn(box, `./scripts/${script}`, { port, env: { FAIL_PORTS: 'port/warning' } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("lsof: WARNING: can't stat() fuse file system /mnt/other");
    expect(result.stderr).toContain('docs/user-guide/cli-setup-guide.md');
    expect(sentTo(box)).toEqual([]);
    expect(fileOf(box)).toBe(before);
  });

  it.each(['port/message', 'port/silent', 'port/warning'])('%s at the last look: no success, and the file stays', async (how) => {
    const box = makeBox();
    const { port } = await SCENES['1 ours on P, named by the file'](box);
    const before = fileOf(box);
    const result = await runIn(box, `./scripts/${script}`, { port, env: { FAIL_PORTS: how, FAIL_FROM: '2' } });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('✓');
    expect(sentTo(box).filter((line) => line.startsWith('-9'))).toEqual([]);
    expect(fileOf(box)).toBe(before);
  });
});

describe.skipIf(SKIP)('Issue #4919: no start after a look that failed', () => {
  it.each(['restart.sh', 'restart-nobuild.sh'])('%s', async (script) => {
    const box = makeBox();
    const result = await runIn(box, `./scripts/${script}`, { port: await freePort(), env: { FAIL_PORTS: 'port/silent', FAIL_FROM: '1' } });
    expect(result.code).toBe(1);
    expect(result.stdout).not.toContain('Starting');
    expect(callsOf(box)).toEqual([]);
  });
});

describe.skipIf(SKIP).each(STOPS)('Issue #4919: without lsof (%s)', (script) => {
  it.each([
    '1 ours on P, named by the file',
    '8 nobody on P, the file names ours on no port',
    '9 nobody on P, the file names an ended process',
  ])('%s: nothing is stopped, the file stays, it says what to do, and ss and fuser are not asked', async (situation) => {
    const box = makeBox();
    withoutLsof(box);
    const { port } = await SCENES[situation](box);
    const before = fileOf(box);
    const listener = box.procs.get('child');
    const result = await runIn(box, `./scripts/${script}`, { port, env: listener ? { SS_LISTENER: String(listener) } : {} });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('ERROR: Nothing was stopped');
    expect(result.stderr).toContain('lsof was not found. Install it');
    expect(result.stderr).toContain('docs/user-guide/cli-setup-guide.md');
    expect(sentTo(box)).toEqual([]);
    expect(callsOf(box)).toEqual([]);
    expect(fileOf(box)).toBe(before);
  });
});

describe.skipIf(SKIP)('Issue #4919: no start on a machine without lsof', () => {
  it.each(['restart.sh', 'restart-nobuild.sh'])('%s', async (script) => {
    const box = makeBox();
    withoutLsof(box);
    expect((await runIn(box, `./scripts/${script}`, { port: await freePort() })).code).toBe(1);
    expect(callsOf(box)).toEqual([]);
  });
});

describe.skipIf(SKIP).each(STOPS)('Issue #4919: all of the server that the PID file names (%s)', (script) => {
  it('one child that cannot be read: nothing is stopped, and the file stays', async () => {
    const box = makeBox();
    writePidFile(box, (await start(box, 'parent', { cwd: box.here, child: { cwd: box.here } })).pid);
    const before = fileOf(box);
    const child = box.procs.get('child')!;
    const result = await runIn(box, `./scripts/${script}`, { port: await freePort(), env: unreadable(box, child) });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`PID ${child} could not be checked`);
    expect(sentTo(box)).toEqual([]);
    expect(fileOf(box)).toBe(before);
  });

  it('what is left when its parent went with the listener is stopped too', async () => {
    const box = makeBox();
    const { pid, port } = await start(box, 'parent', {
      cwd: box.here,
      child: { cwd: box.here, listen: 0 },
      sibling: { cwd: box.here },
      endsWithChild: true,
    });
    writePidFile(box, pid);
    expect((await runIn(box, `./scripts/${script}`, { port })).code).toBe(0);
    expect(await aliveNames(box)).toEqual([]);
    expect(fs.existsSync(pidFileOf(box))).toBe(false);
  });

  it('its children are stopped when it does not lead its process group, and the leader is not', async () => {
    // `nohup npm start &` in a script: the group is that of whoever ran the script.
    const box = makeBox();
    await start(box, 'shell', { cwd: box.here, child: { cwd: box.here, child: { cwd: box.here } } }, 'parent');
    writePidFile(box, box.procs.get('parent')!);
    expect((await runIn(box, `./scripts/${script}`, { port: await freePort() })).code).toBe(0);
    expect(signalledNames(box)).toEqual(['grandchild', 'parent']);
    expect(await aliveNames(box)).toEqual(['shell']);
  });
});

describe.skipIf(SKIP).each(STOPS)('Issue #4919: a PID file written again during the stop stays (%s)', (script) => {
  it.each([
    ['another number', `echo 999999 > logs/server.pid`],
    ['the same number, later', `touch logs/server.pid`],
  ])('%s', async (_label, change) => {
    const box = makeBox();
    const { pid, port } = await start(box, 'ours', { cwd: box.here, listen: 0 });
    writePidFile(box, pid, -1);
    const result = await runIn(box, `./scripts/${script}`, { port, env: { ON_SHOW: change } });
    expect(result.code).toBe(0);
    expect(await aliveNames(box)).toEqual([]);
    expect(fs.existsSync(pidFileOf(box))).toBe(true);
    expect(result.stdout).toContain('logs/server.pid was written again');
  });
});

describe.skipIf(SKIP)('Issue #4919: the way by hand in the documents', () => {
  const DOCUMENTS = ['DEPLOYMENT.md', 'user-guide/cli-setup-guide.md', 'internal/TESTING_GUIDE.md'].flatMap((name) => [`docs/${name}`, `docs/en/${name}`]);
  const blocksOf = (rel: string): string[] =>
    [...fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').matchAll(/^```bash\n([\s\S]*?)^```/gm)]
      .map((match) => match[1])
      .filter((block) => /\bkill\b/.test(block) && block.includes('lsof'));

  it.each(DOCUMENTS)('%s names the script that asks who it is, and reads the PIDs once', (rel) => {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const blocks = blocksOf(rel);
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(text.slice(0, text.indexOf(block))).toContain('CM_PORT=3000 ./scripts/stop-server.sh');
      expect(block.match(/-iTCP:3000/g)).toHaveLength(1);
    }
  });

  it.each(DOCUMENTS)('%s: with nobody on the port it does nothing, without an error', async (rel) => {
    const box = makeBox();
    const port = await freePort();
    for (const block of blocksOf(rel)) {
      const result = await runIn(box, block.replaceAll('3000', String(port)), { port });
      expect(result).toMatchObject({ code: 0, screen: '' });
    }
  });

  it.each(DOCUMENTS)('%s: it stops the process it showed, and only after a yes', async (rel) => {
    const box = makeBox();
    const { pid, port } = await start(box, 'ours', { cwd: box.here, listen: 0 });
    const file = path.join(box.root, 'by-hand.sh');
    fs.writeFileSync(file, blocksOf(rel)[0].replaceAll('3000', String(port)));
    const refused = await runIn(box, `echo no | bash '${file}'`, { port });
    expect(refused.stdout).toContain(`p${pid}`);
    expect(refused.stdout).toContain(`n${box.here}`);
    expect(sentTo(box)).toEqual([]);
    await runIn(box, `echo yes | bash '${file}'`, { port });
    expect(signalledNames(box)).toEqual(['ours']);
  });

  it.each([
    ['docs/user-guide/cli-setup-guide.md', '### ポート競合', '警告'],
    ['docs/en/user-guide/cli-setup-guide.md', '### Port Conflict', 'warning'],
  ])('%s has the section the stop scripts name, for a machine without lsof or with its warnings', (rel, heading, warning) => {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const section = text.slice(text.indexOf(heading)).split('\n### ')[0];
    expect(section.startsWith(heading)).toBe(true);
    expect(section).toContain('ss -ltnp');
    expect(section).toContain(warning);
    const helper = fs.readFileSync(path.join(REPO_ROOT, 'scripts/lib/port-pids.sh'), 'utf8');
    expect(helper).toContain(rel);
    expect(helper).toContain(heading.replace('### ', ''));
  });

  it('uat.md does not say that stop.sh stops whoever is on the port', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, '.claude/commands/uat.md'), 'utf8');
    const line = text.split('\n').find((one) => one.startsWith('`./scripts/stop.sh` / `./scripts/build-and-start.sh`'));
    expect(line).toContain('使わない');
    expect(line).toContain('3000');
    expect(line).not.toContain('ポートだけを見て止める');
  });
});

describe.skipIf(SKIP)('Issue #4919: mutations of these looks are red', () => {
  it('without lsof, ss is asked instead', async () => {
    const box = makeBox();
    mutate(box, 'lib/port-pids.sh', 'told=false  # no lsof', `pids=$(ss -ltnp | sed -n 's/.*pid=\\([0-9]*\\),.*/\\1/p')`);
    withoutLsof(box);
    const { pid, port } = await start(box, 'ours', { cwd: box.here, listen: 0 });
    await runIn(box, './scripts/stop.sh', { port, env: { SS_LISTENER: String(pid) } });
    expect(signalledNames(box)).toEqual(['ours']);
  });

  it.each([
    ['the warnings of the first look are suppressed', 'port/warning', '-sTCP:LISTEN -t +w', '-sTCP:LISTEN -t'],
    ['the warnings of the first look are passed over', 'port/warning', "grep -qvE '^[0-9]*$'", "grep -vE 'WARNING|incomplete' | grep -qvE '^[0-9]*$'"],
    ['the warnings about the PID file are suppressed', 'ports/warning', 'lsof +w -nP -a', 'lsof -w -nP -a'],
    ['the warnings about the PID file are passed over', 'ports/warning', "grep -qvE '^(p", "grep -vE 'WARNING|incomplete' | grep -qvE '^(p"],
  ])('%s', async (_label, how, from, to) => {
    const box = makeBox();
    mutate(box, 'lib/port-pids.sh', from, to);
    const { port } = await SCENES['8 nobody on P, the file names ours on no port'](box);
    await runIn(box, './scripts/stop.sh', { port, env: { FAIL_PORTS: how } });
    expect(signalledNames(box)).toEqual(['parent']);
  });

  it('the PID file is removed without a look', async () => {
    const box = makeBox();
    mutate(box, 'lib/port-pids.sh', '[ "$(pid_file_state "$1")" = "$STOP_FILE_STATE" ]', 'true');
    const { pid, port } = await start(box, 'ours', { cwd: box.here, listen: 0 });
    writePidFile(box, pid);
    await runIn(box, './scripts/stop.sh', { port, env: { ON_SHOW: 'echo 999999 > logs/server.pid' } });
    expect(fs.existsSync(pidFileOf(box))).toBe(false);
  });
});
