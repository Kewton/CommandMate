/**
 * Issue #4572 (PR-2): `build-and-start.sh` and `/rebuild` refuse BEFORE they touch anything.
 *
 * Everything runs in a copy under the temp directory, with fake `npm` / `nohup` / `sleep` / `pm2` /
 * `kill` first on PATH. The fake `lsof` answers the port lookup from the test's environment and hands
 * only the cwd question to the real one; the fake `ps` hands over to the real one (both only read).
 * `/rebuild` is the command line taken from SKILL.md, against stand-ins for stop.sh and
 * build-and-start.sh that only record that they ran. The "servers" are this test's own children.
 *
 * @vitest-environment node
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const PORT = '39457';
const TIMEOUT = 60_000;

const tempDirs: string[] = [];
const children: ChildProcess[] = [];

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, 'exit');
  child.kill('SIGKILL');
  await gone;
}

afterEach(async () => {
  for (const child of children.splice(0)) await stopChild(child);
  // The servers that a fake brought up: their parent is gone, so only their PID file names them.
  for (const dir of tempDirs) {
    const file = path.join(dir, 'calls.log.pid');
    if (fs.existsSync(file) && pidAlive(Number(fs.readFileSync(file, 'utf8')))) process.kill(Number(fs.readFileSync(file, 'utf8')), 'SIGKILL');
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Sandbox {
  project: string;
  bin: string;
  calls: string;
}

const LOGGED = (name: string, rest: string): string => `#!/bin/bash\necho "${name} $*" >> "$FAKE_CALLS"\n${rest}\n`;

/**
 * `FAKE_APPEAR` names the fake at which another start brings a production server up from this checkout, on
 * another port, with its PID file. `FAKE_NEXT` makes the fake build load the real next.config.js.
 */
const FAKES: Record<string, string> = {
  'appear-at': [
    '#!/bin/bash',
    '[ "$FAKE_APPEAR" = "$1" ] && [ ! -e "$FAKE_CALLS.pid" ] || exit 0',
    'node dist/server/server.js 0 > "$FAKE_CALLS.up" 2>&1 < /dev/null &',
    'echo $! | tee "$FAKE_CALLS.pid" > logs/server.pid',
    'until [ -s "$FAKE_CALLS.up" ]; do /bin/sleep 0.05; done',
    '',
  ].join('\n'),
  mkdir: '#!/bin/bash\nappear-at mkdir\nPATH=/usr/bin:/bin exec mkdir "$@"\n',
  npm: LOGGED(
    'npm',
    [
      'appear-at "npm $*"',
      `[ "$*" = 'run build:all' ] && [ -n "$FAKE_NEXT" ] && exec node -e "require('./next.config.js')('phase-production-build')"`,
      'exit 0',
    ].join('\n'),
  ),
  pm2: LOGGED('pm2', 'exit 0'),
  kill: LOGGED('kill', 'exit 0'),
  sleep: '#!/bin/bash\nexec /bin/sleep 0.05\n',
  nohup: LOGGED('nohup', 'exec /bin/sleep 2'),
  ps: '#!/bin/bash\nPATH=/usr/bin:/bin exec ps "$@"\n',
  lsof: [
    '#!/bin/bash',
    'case " $* " in',
    '  *" -d cwd "*) PATH=/usr/sbin:/usr/bin:/sbin:/bin exec lsof "$@" ;;',
    `  *" -iTCP:${PORT} "*) [ -n "$FAKE_LISTENERS" ] && printf '%s\\n' $FAKE_LISTENERS && exit 0 ;;`,
    'esac',
    'exit 1',
    '',
  ].join('\n'),
};

function makeSandbox(): Sandbox {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'check-live-4572-')));
  tempDirs.push(root);
  const project = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  for (const dir of ['scripts/lib', 'scripts/orchestrate', 'dist/server', 'logs', 'data', '.next']) {
    fs.mkdirSync(path.join(project, dir), { recursive: true });
  }
  fs.mkdirSync(bin);
  for (const [name, text] of Object.entries(FAKES)) fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  for (const name of ['build-and-start.sh', 'check-live-checkout.sh', 'load-env.sh', 'lib/port-pids.sh', 'lib/live-checkout.cjs', 'orchestrate/heavy-runs.mjs']) {
    const source = path.join(REPO_ROOT, 'scripts', name);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(project, 'scripts', name));
  }
  fs.writeFileSync(
    path.join(project, 'dist/server/server.js'),
    "console.log('up'); const ms = Number(process.argv[2]); if (ms) setTimeout(() => process.exit(0), ms); setInterval(() => {}, 1 << 30);\n",
  );
  fs.writeFileSync(path.join(project, 'data/db.sqlite'), 'db');
  fs.writeFileSync(path.join(project, '.next/BUILD_ID'), 'old');
  // Over the rotation threshold: a run that got as far as the rotation shows in the snapshot.
  fs.writeFileSync(path.join(project, 'logs/server.log'), Buffer.alloc(11 * 1024 * 1024, 'x'));
  const calls = path.join(root, 'calls.log');
  fs.writeFileSync(calls, '');
  return { project, bin, calls };
}

/** What the real next.config.js needs to load. */
function addNextConfig(box: Sandbox): void {
  fs.mkdirSync(path.join(box.project, 'src'));
  for (const name of ['next.config.js', 'package.json', 'src/i18n.ts']) fs.copyFileSync(path.join(REPO_ROOT, name), path.join(box.project, name));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(box.project, 'node_modules'), 'dir');
}

async function startServer(box: Sandbox, exitAfterMs = 0): Promise<ChildProcess & { pid: number }> {
  const child = spawn(path.join(box.bin, 'node'), ['dist/server/server.js', String(exitAfterMs)], {
    cwd: box.project,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  await once(child.stdout!, 'data');
  return child as ChildProcess & { pid: number };
}

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function run(box: Sandbox, command: string, env: Record<string, string> = {}): Promise<Result> {
  const child = spawn('/bin/bash', ['-c', command], {
    cwd: box.project,
    env: {
      NODE_ENV: 'test',
      PATH: `${box.bin}:${SYSTEM_PATH}`,
      HOME: box.project,
      FAKE_CALLS: box.calls,
      FAKE_LISTENERS: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += String(chunk)));
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout, stderr };
}

const callsOf = (box: Sandbox): string[] => fs.readFileSync(box.calls, 'utf8').split('\n').filter(Boolean);

/** Every file and directory of the project: bytes and modification time. */
function snapshot(root: string): Record<string, string> {
  const seen: Record<string, string> = {};
  const visit = (file: string): void => {
    const stat = fs.lstatSync(file);
    const bytes = stat.isDirectory() ? 'dir' : createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    seen[path.relative(root, file)] = `${bytes} ${stat.mode} ${stat.mtimeMs}`;
    if (stat.isDirectory()) for (const name of fs.readdirSync(file)) visit(path.join(file, name));
  };
  visit(root);
  return seen;
}

const isAlive = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null;

// =============================================================================
// build-and-start.sh
// =============================================================================

describe('Issue #4572 PR-2: build-and-start.sh', () => {
  describe.each(['', ' --daemon'])('build-and-start.sh%s', (flag) => {
    const command = `./scripts/build-and-start.sh${flag}`;
    const env = { CM_PORT: PORT, CM_STOP_GRACE_SECONDS: '1' };

    it('refuses with nothing changed: server, DB, logs, .next, dist/', async () => {
      const box = makeSandbox();
      const server = await startServer(box);
      const before = snapshot(box.project);
      const result = await run(box, command, env);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`in use by a running production server (PID ${server.pid}, ${box.project})`);
      expect(callsOf(box)).toEqual([]);
      expect(snapshot(box.project)).toEqual(before);
      expect(isAlive(server)).toBe(true);
    }, TIMEOUT);

    it('waits for a server on its way out, then builds', async () => {
      const box = makeSandbox();
      await startServer(box, 1500);
      const result = await run(box, command, { CM_PORT: PORT, CM_STOP_GRACE_SECONDS: '30' });
      expect(result.code, result.stderr).toBe(0);
      expect(callsOf(box).slice(0, 2)).toEqual(['npm run db:init', 'npm run build:all']);
    }, TIMEOUT);

    it('runs as before when no server is there', async () => {
      const box = makeSandbox();
      const result = await run(box, command, env);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(callsOf(box)).toEqual(['npm run db:init', 'npm run build:all', flag ? 'nohup npm start' : 'npm start']);
    }, TIMEOUT);

    it('takes the override without waiting', async () => {
      const box = makeSandbox();
      const server = await startServer(box);
      const result = await run(box, command, { CM_PORT: PORT, CM_STOP_GRACE_SECONDS: '600', CM_BUILD_OVER_LIVE_PID: String(server.pid) });
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr.split('\n').filter((line) => line.includes('CM_BUILD_OVER_LIVE_PID'))).toHaveLength(1);
      expect(callsOf(box)).toContain('npm run build:all');
    }, TIMEOUT);

    it("says the override once, with the build's own check in the same run", async () => {
      const box = makeSandbox();
      addNextConfig(box);
      const server = await startServer(box);
      const result = await run(box, command, { ...env, FAKE_NEXT: '1', CM_BUILD_OVER_LIVE_PID: String(server.pid) });
      expect(result.code, result.stderr).toBe(0);
      expect(callsOf(box)).toContain('npm run build:all');
      expect(result.stderr.split('\n').filter((line) => line.includes('CM_BUILD_OVER_LIVE_PID'))).toHaveLength(1);
    }, TIMEOUT);

    // The order is: check, directories and log rotation, check again, db:init, build (which checks too).
    it.each([
      { at: 'mkdir', when: 'before db:init: the DB is not migrated', calls: [] },
      { at: 'npm run build:all', when: 'after db:init: the build refuses', calls: ['npm run db:init', 'npm run build:all'] },
    ])('a server that appears after the first check, $when, and nothing is stopped', async ({ at, calls }) => {
      const box = makeSandbox();
      addNextConfig(box);
      for (const name of ['stop.sh', 'stop-server.sh']) {
        fs.writeFileSync(path.join(box.project, 'scripts', name), LOGGED(name, 'exit 0'), { mode: 0o755 });
      }
      // bash's own kill would not reach the fake one.
      const bashEnv = path.join(box.bin, 'bash-env');
      fs.writeFileSync(bashEnv, 'enable -n kill\n');
      const result = await run(box, command, { ...env, FAKE_NEXT: '1', FAKE_APPEAR: at, BASH_ENV: bashEnv });
      const pid = fs.readFileSync(`${box.calls}.pid`, 'utf8');
      expect(callsOf(box)).toEqual(calls);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`in use by a running production server (PID ${pid.trim()}, ${box.project})`);
      expect(fs.existsSync(path.join(box.project, 'logs/server.log.1'))).toBe(true);
      expect(pidAlive(Number(pid))).toBe(true);
      expect(fs.readFileSync(path.join(box.project, 'logs/server.pid'), 'utf8')).toBe(pid);
    }, TIMEOUT);
  });

  it('still answers --help while a server runs', async () => {
    const box = makeSandbox();
    await startServer(box);
    expect(await run(box, './scripts/build-and-start.sh --help')).toMatchObject({ code: 0, stderr: '' });
  }, TIMEOUT);
});

// =============================================================================
// check-live-checkout.sh
// =============================================================================

describe('Issue #4572 PR-2: check-live-checkout.sh', () => {
  it('leaves out only the server that listens on --except-port', async () => {
    const box = makeSandbox();
    const own = await startServer(box);
    const listening = { FAKE_LISTENERS: String(own.pid) };
    const check = `./scripts/check-live-checkout.sh --except-port ${PORT}`;
    expect((await run(box, check, listening)).code).toBe(0);
    expect((await run(box, './scripts/check-live-checkout.sh', listening)).code).toBe(1);
    const other = await startServer(box);
    const refused = await run(box, check, listening);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(`(PID ${other.pid}, `);
  }, TIMEOUT);

  it.each(['--except-port', '--except-port x', '--except-port 70000', '--wait x', '--nope'])('rejects "%s"', async (args) => {
    expect((await run(makeSandbox(), `./scripts/check-live-checkout.sh ${args}`)).code).toBe(2);
  }, TIMEOUT);

  it.each<[string, string, Record<string, string>, boolean]>([
    ['.env', `CM_PORT=${PORT}\n`, {}, true],
    ['.env, the older name', `MCBD_PORT=${PORT}\n`, {}, true],
    ['the environment before .env', 'CM_PORT=39111\n', { CM_PORT: PORT }, true],
    ['the default, which is not that port', '', {}, false],
    ['an empty CM_PORT, which .env does not fill: the default', `CM_PORT=${PORT}\n`, { CM_PORT: '' }, false],
    ['an empty CM_PORT, then the older name in .env', `CM_PORT=39111\nMCBD_PORT=${PORT}\n`, { CM_PORT: '' }, true],
    ['an empty CM_PORT, then the older name in the environment', 'CM_PORT=39111\nMCBD_PORT=39112\n', { CM_PORT: '', MCBD_PORT: PORT }, true],
    ['both names empty: the default', `CM_PORT=${PORT}\nMCBD_PORT=${PORT}\n`, { CM_PORT: '', MCBD_PORT: '' }, false],
  ])('--except-port auto reads the port from %s', async (_label, dotenv, env, found) => {
    const box = makeSandbox();
    fs.writeFileSync(path.join(box.project, '.env'), dotenv);
    const own = await startServer(box);
    const result = await run(box, './scripts/check-live-checkout.sh --except-port auto', { FAKE_LISTENERS: String(own.pid), ...env });
    expect(result.code, result.stderr).toBe(found ? 0 : 1);
    // What /rebuild hands to the stop and the start.
    if (found) expect(result.stdout).toBe(`${PORT}\n`);
  }, TIMEOUT);

  it('--except-port auto refuses where stop.sh would: .env names another DB', async () => {
    const box = makeSandbox();
    fs.writeFileSync(path.join(box.project, '.env'), 'CM_DB_PATH=/a/one.db\n');
    const result = await run(box, './scripts/check-live-checkout.sh --except-port auto', { CM_DB_PATH: '/a/two.db' });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('CM_DB_PATH in the environment differs from .env');
  }, TIMEOUT);

  it('stop.sh and build-and-start.sh, which answers for auto, have one rule for the port', () => {
    const ruleOf = (name: string): string[] =>
      fs.readFileSync(path.join(REPO_ROOT, 'scripts', name), 'utf8').split('\n').map((line) => line.trim())
        .filter((line) => line.startsWith('PORT=') || (line.startsWith('source ') && line.includes('load-env.sh')));
    expect(ruleOf('stop.sh')).toHaveLength(2);
    expect(ruleOf('build-and-start.sh')).toEqual(ruleOf('stop.sh'));
  });

  it('build-and-start.sh --print-port only prints', async () => {
    const box = makeSandbox();
    await startServer(box);
    const before = snapshot(box.project);
    expect(await run(box, './scripts/build-and-start.sh --print-port', { CM_PORT: PORT })).toEqual({ code: 0, stdout: `${PORT}\n`, stderr: '' });
    expect(callsOf(box)).toEqual([]);
    expect(snapshot(box.project)).toEqual(before);
  }, TIMEOUT);
});

// =============================================================================
// /rebuild
// =============================================================================

/** The two command lines of SKILL.md's Step 2: without a port, and with one. */
function rebuildCommands(): { plain: string; withPort: string } {
  const skill = fs.readFileSync(path.join(REPO_ROOT, '.claude/skills/rebuild/SKILL.md'), 'utf8');
  const step = skill.slice(skill.indexOf('### Step 2'), skill.indexOf('## 完了報告形式'));
  const blocks = [...step.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1].trim());
  expect(blocks).toHaveLength(2);
  return { plain: blocks[0], withPort: blocks[1] };
}

function makeRebuildSandbox(): Sandbox {
  const box = makeSandbox();
  const scripts = path.join(box.project, 'scripts');
  fs.renameSync(path.join(scripts, 'build-and-start.sh'), path.join(scripts, 'real-build-and-start.sh'));
  for (const name of ['stop.sh', 'build-and-start.sh']) {
    // Which port to use is a question to the real script; everything else is only recorded.
    const text = `#!/bin/bash
[ "$1" = --print-port ] && exec bash "$(dirname "$0")/real-build-and-start.sh" --print-port
echo "\${CM_PORT-unset}" >> "$FAKE_CALLS.ports"
echo "${name} $*" >> "$FAKE_CALLS"
`;
    fs.writeFileSync(path.join(scripts, name), text, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(box.project, '.env'), `CM_PORT=${PORT}\n`);
  return box;
}

describe.each(['plain', 'withPort'] as const)('Issue #4572 PR-2: /rebuild (%s)', (form) => {
  const commandFor = (box: Sandbox): string =>
    rebuildCommands()[form].replaceAll('{TARGET_DIR}', box.project).replaceAll('{port}', PORT);
  const both = ['stop.sh ', 'build-and-start.sh --daemon'];

  it('no server: runs as before', async () => {
    const box = makeRebuildSandbox();
    expect((await run(box, commandFor(box))).code).toBe(0);
    expect(callsOf(box)).toEqual(both);
  }, TIMEOUT);

  it('a server on the port being restarted: runs as before', async () => {
    const box = makeRebuildSandbox();
    const own = await startServer(box);
    expect((await run(box, commandFor(box), { FAKE_LISTENERS: String(own.pid) })).code).toBe(0);
    expect(callsOf(box)).toEqual(both);
  }, TIMEOUT);

  it('a server on another port: refuses and stops nothing', async () => {
    const box = makeRebuildSandbox();
    const own = await startServer(box);
    await startServer(box);
    expect((await run(box, commandFor(box), { FAKE_LISTENERS: String(own.pid) })).code).not.toBe(0);
    expect(callsOf(box)).toEqual([]);
  }, TIMEOUT);

  it('the override is not for this check: a server on another port is still refused', async () => {
    const box = makeRebuildSandbox();
    const own = await startServer(box);
    const other = await startServer(box);
    const result = await run(box, commandFor(box), { FAKE_LISTENERS: String(own.pid), CM_BUILD_OVER_LIVE_PID: String(other.pid) });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`(PID ${other.pid}, `);
    expect(callsOf(box)).toEqual([]);
  }, TIMEOUT);

  it('the check, the stop and the start get one port, with an empty CM_PORT in the environment', async () => {
    const box = makeRebuildSandbox();
    fs.writeFileSync(path.join(box.project, '.env'), `CM_PORT=39111\nMCBD_PORT=${PORT}\n`);
    const own = await startServer(box);
    const result = await run(box, commandFor(box), { FAKE_LISTENERS: String(own.pid), CM_PORT: '' });
    expect(result.code, result.stderr).toBe(0);
    expect(fs.readFileSync(`${box.calls}.ports`, 'utf8')).toBe(`${PORT}\n${PORT}\n`);
  }, TIMEOUT);

  it('an older branch without the check: one warning, then as before', async () => {
    const box = makeRebuildSandbox();
    fs.rmSync(path.join(box.project, 'scripts/check-live-checkout.sh'));
    const result = await run(box, commandFor(box));
    expect(result.code).toBe(0);
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
    expect(result.stderr).toMatch(/^WARNING: /);
    expect(callsOf(box)).toEqual(both);
  }, TIMEOUT);
});
