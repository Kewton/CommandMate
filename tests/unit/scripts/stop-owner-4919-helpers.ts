/**
 * Issue #4919: what the `stop-owner-4919*.test.ts` files share.
 *
 * NOTHING HERE MAY REACH A SERVER THAT THE TEST DID NOT START. A stop script finds its target by port, and
 * without a `.env` that port is 3000. So:
 *
 *   - only copies of the scripts under the temp directory run, with an environment made from nothing;
 *   - `runIn` is the one way to run them, and it throws without a port, and for 3000 and 60301. The rows
 *     about the default port run with an `lsof` that never looks at the machine's ports;
 *   - `kill` is replaced twice, as bash's builtin (a function, through BASH_ENV) and as the program xargs
 *     starts (bin/kill). A signal for a process that is not on the list of this test's own, by its number
 *     and its start, is not sent; it is written down, and `runIn` throws.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';

export const REPO_ROOT = path.resolve(__dirname, '../../..');
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const FORBIDDEN_PORTS = [3000, 60301];
export const TIMEOUT = 60_000;

const onSystemPath = (tool: string): boolean =>
  spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { env: { NODE_ENV: 'test', PATH: SYSTEM_PATH } }).status === 0;

/** The real `lsof` is needed, and a real `pm2` must not be reachable. */
export const SKIP = !onSystemPath('lsof') || onSystemPath('pm2');

/** No process of these tests outlives this, even when the run is cut off before its clean-up. */
const LIFE_MS = 60_000;

const SCRIPTS = [
  'load-env.sh',
  'stop.sh',
  'stop-server.sh',
  'start.sh',
  'build-and-start.sh',
  'restart.sh',
  'restart-nobuild.sh',
  'status.sh',
  'lib/port-pids.sh',
  'lib/live-checkout.cjs',
];

/** The process under test, reduced to: where it runs, what it listens on, what it started. */
const PROC_JS = `
const { spawn } = require('node:child_process');
const net = require('node:net');
const spec = JSON.parse(process.env.PROC_SPEC);
setTimeout(() => process.exit(0), ${LIFE_MS});
const ready = (more) => process.stdout.write(JSON.stringify({ pid: process.pid, ...more }) + '\\n');
const server = net.createServer((socket) => socket.on('error', () => {}));
if (spec.movesTo) {
  const fs = require('node:fs');
  const watch = setInterval(() => {
    if (!fs.existsSync(spec.movesTo.cue)) return;
    clearInterval(watch);
    process.chdir(spec.movesTo.dir);
    fs.writeFileSync(spec.movesTo.cue + '.done', '');
  }, 5);
}
if (spec.ignoreTerm) process.on('SIGTERM', () => {});
if (spec.exitAfterTermMs) {
  process.on('SIGTERM', () => {
    server.close();
    setTimeout(() => process.exit(0), spec.exitAfterTermMs);
  });
}
const begin = (one, then) => {
  const child = spawn(process.execPath, [__filename], {
    cwd: one.cwd,
    env: { ...process.env, PROC_SPEC: JSON.stringify(one) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  child.stdout.once('data', (text) => then(JSON.parse(text)));
  return child;
};
if (spec.child) {
  const child = begin(spec.child, (answer) =>
    spec.sibling ? begin(spec.sibling, (sibling) => ready({ child: answer, sibling })) : ready({ child: answer }));
  if (spec.endsWithChild) child.once('exit', () => process.exit(0));
} else if (spec.takes) {
  // Binds the port as soon as its holder lets go.
  server.on('error', () => setTimeout(() => server.listen(spec.takes, '127.0.0.1'), 5));
  server.listen(spec.takes, '127.0.0.1');
  ready();
} else if (spec.listen !== undefined) {
  server.listen(spec.listen, spec.host || '127.0.0.1', () => ready({ port: server.address().port }));
} else {
  ready();
}
`;

/**
 * A process of the tests. The number alone could be another process's by the time a signal goes to it, so
 * the start says which one is meant, as in the scripts under test (to the second: `ps` tells no more).
 */
export interface Fixture {
  pid: number;
  start: string;
}

/** Empty when there is no such process. The fence reads it in the same words. */
const startOf = (pid: number): string =>
  spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { NODE_ENV: 'test', LC_ALL: 'C', TZ: 'UTC0' } })
    .stdout.trim().replace(/ +/g, ' ');

/** To be taken right after the start of the process. */
export const fixtureOf = (pid: number): Fixture => ({ pid, start: startOf(pid) });

export const stillThere = ({ pid, start }: Fixture): boolean => start !== '' && startOf(pid) === start;

/** The clean-up: ends those that are still the process they were. */
export function endFixtures(fixtures: readonly Fixture[]): void {
  for (const fixture of fixtures) {
    if (!stillThere(fixture)) continue;
    try {
      process.kill(fixture.pid, 'SIGKILL');
    } catch {
      // It ended.
    }
  }
}

const allowedLines = (fixtures: readonly Fixture[]): string => fixtures.map(({ pid, start }) => `${pid} ${start}\n`).join('');

/** What the fence compares, for the test that takes the start out of it. */
export const FENCE_MATCH = 'grep -qxF -e "$pid $start"';
export const FENCE_MATCH_NUMBER_ONLY = 'grep -q -e "^$pid "';

const FENCE = `
fenced_kill() {
  local signal=-TERM arg pid start rc=0 zero=false
  case "$1" in
    -0) zero=true; signal=-0; shift ;;
    --) shift ;;
    -[A-Z]*|-9|-15) signal=$1; shift ;;
  esac
  [ "$1" = "--" ] && shift
  for arg in "$@"; do
    pid=\${arg#-}
    start=$(LC_ALL=C TZ=UTC0 /bin/ps -o lstart= -p "$pid" 2>/dev/null | tr -s ' ' | sed -e 's/^ //' -e 's/ $//')
    if [ "$zero" = true ]; then
      /bin/kill -0 "$arg" 2>/dev/null || rc=1
    elif [ -z "$start" ] && grep -q -e "^$pid " "$FENCE_DIR/allowed"; then
      rc=1 # one of the test's, and it ended: there is nobody to signal
    elif ${FENCE_MATCH} "$FENCE_DIR/allowed"; then
      echo "$signal $pid" >> "$FENCE_DIR/sent"
      /bin/kill "$signal" -- "$arg" 2>/dev/null || rc=1
    else
      echo "$signal $arg" >> "$FENCE_DIR/blocked"
      rc=1
    fi
  done
  return $rc
}
`;

/**
 * Real answers, except that the directory of the PIDs in UNREADABLE cannot be read, and that a look at the
 * ports fails as FAIL_PORTS says, `<which look>/<how>`. The looks are `port`, who listens on the port (from the
 * FAIL_FROM-th time on), and `ports`, which ports a process has; `silent` fails without a word. `warning` is
 * a real answer after a warning, which is only told as lsof tells it: not with -w, nor with -t, which means -w,
 * unless a +w follows.
 */
const LSOF = `#!/bin/bash
fail() {
  [ "\${FAIL_PORTS#*/}" = silent ] && exit 2
  if [ "\${FAIL_PORTS#*/}" = warning ]; then
    case " $* " in
      *" +w "*) ;;
      *" -w "*|*" -t "*) return ;;
    esac
    echo "lsof: WARNING: can't stat() fuse file system /mnt/other" >&2
    echo '      Output information may be incomplete.' >&2
    return
  fi
  echo 'lsof: cannot read the kernel tables' >&2
  exit 1
}
case " $* " in
  *" -iTCP:"*)
    if [ "\${FAIL_PORTS%%/*}" = port ]; then
      echo look >> "$FENCE_DIR/looks"
      [ "$(grep -c look "$FENCE_DIR/looks")" -lt "\${FAIL_FROM:-1}" ] || fail "$@"
    fi ;;
  *" -iTCP "*) [ "\${FAIL_PORTS%%/*}" != ports ] || fail "$@" ;;
esac
case " $* " in
  *" -d cwd "*) ;;
  *)
    if [ -n "$FAKE_LISTENERS" ]; then
      case " $* " in
        *" -iTCP:\${FAKE_LISTENERS%%=*} "*) printf '%s\\n' "\${FAKE_LISTENERS#*=}"; exit 0 ;;
        *) exit 1 ;;
      esac
    fi ;;
esac
PATH=${SYSTEM_PATH}
[ -n "$UNREADABLE" ] || exec lsof "$@"
case " $* " in
  *" -d cwd "*) lsof "$@" | awk -v pid="p$UNREADABLE" '/^p/ { hide = ($0 == pid) } !hide'; exit 0 ;;
esac
exec lsof "$@"
`;

/** Real, but the SHOW_NUMBER-th time a command line is read, to be shown, ON_SHOW happens first. */
const PS = `#!/bin/bash
case " $* " in
  *" command= "*)
    echo shown >> "$FENCE_DIR/shown"
    [ -z "$ON_SHOW" ] || [ "$(grep -c shown "$FENCE_DIR/shown")" != "\${SHOW_NUMBER:-1}" ] || eval "$ON_SHOW" ;;
esac
PATH=${SYSTEM_PATH}
exec ps "$@"
`;

/**
 * What a machine without lsof may have instead. They would answer with the PID SS_LISTENER, while it runs, and
 * no script is to ask them: a line of `ss` cannot be read without doubt, and `fuser` names clients too.
 */
const SS = `#!/bin/bash
echo "ss $*" >> "$FENCE_DIR/calls"
echo 'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process'
if [ -n "$SS_LISTENER" ] && /bin/kill -0 "$SS_LISTENER" 2>/dev/null; then
  echo "LISTEN 0 511 127.0.0.1:$CM_PORT 0.0.0.0:* users:((\\"node\\",pid=$SS_LISTENER,fd=18))"
fi
`;
const FUSER = `#!/bin/bash
echo "fuser $*" >> "$FENCE_DIR/calls"
/bin/kill -0 "$SS_LISTENER" 2>/dev/null && printf ' %s' "$SS_LISTENER"
`;

/** Makes the box a machine without lsof (for the ports; macOS has no other way to read a directory). */
export function withoutLsof(box: Box): void {
  mutate(box, 'lib/port-pids.sh', 'command -v lsof ', 'command -v lsof-is-not-here ');
  executable(path.join(box.bin, 'ss'), SS);
  executable(path.join(box.bin, 'fuser'), FUSER);
}

/** Linux reads /proc, which no program on PATH stands in front of. */
const HIDE_CWD_JS = `
const fs = require('node:fs');
const readlink = fs.readlinkSync;
fs.readlinkSync = (file, ...rest) => {
  if (file === '/proc/' + process.env.UNREADABLE + '/cwd') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
  return readlink(file, ...rest);
};
`;

export interface Box {
  root: string;
  /** The checkout the scripts are run from. */
  here: string;
  /** Another checkout: the same path with something added, so that a prefix would match it. */
  there: string;
  bin: string;
  fence: string;
  procs: Map<string, number>;
}

const roots: string[] = [];
const children: ChildProcess[] = [];
/** Everything `start` started, children included: what is left when the leader of its group ended. */
const fixtures: Fixture[] = [];

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    // Once it was collected, its number is anybody's.
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      // Its own group: detached, so what it started goes with it and nothing else does.
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      // It ended.
    }
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
  }
  endFixtures(fixtures.splice(0));
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const executable = (file: string, text: string): void => fs.writeFileSync(file, text, { mode: 0o755 });

function installFence(root: string, bin: string, fence: string): void {
  fs.writeFileSync(path.join(root, 'bash-env.sh'), `${FENCE}\nkill() { fenced_kill "$@"; }\necho loaded >> "$FENCE_DIR/loaded"\n`);
  for (const name of ['allowed', 'sent', 'blocked', 'calls', 'loaded']) fs.writeFileSync(path.join(fence, name), '');
  executable(path.join(bin, 'kill'), `#!/bin/bash\n${FENCE}\nfenced_kill "$@"\n`);
}

const isForbidden = (port: number): boolean => !Number.isInteger(port) || port < 1 || FORBIDDEN_PORTS.includes(port);

/**
 * The same fence for the older tests that run a copy of the stop scripts (Issue #2488, Issue #2473).
 * `sandbox` is their copy, and `sandbox/bin` must be first on PATH.
 */
export function fenceSandbox(sandbox: string): {
  /** What to add, last, to the environment of a run. Throws for a port that a test may not use. */
  env: (port: string | undefined, mayBeSignalled: readonly Fixture[]) => Record<string, string>;
  /** To call after the run: throws when a signal was held back, or when the fence was not loaded. */
  check: () => void;
} {
  const root = path.join(sandbox, 'fence');
  for (const dir of [path.join(root, 'home'), path.join(root, 'tmp'), path.join(sandbox, 'bin')]) fs.mkdirSync(dir, { recursive: true });
  installFence(root, path.join(sandbox, 'bin'), root);
  return {
    env(port, mayBeSignalled) {
      if (isForbidden(Number(port ?? NaN))) throw new Error(`refusing to run a stop or a start for port ${String(port)}`);
      fs.writeFileSync(path.join(root, 'allowed'), allowedLines(mayBeSignalled.filter(stillThere)));
      return {
        CM_PORT: String(port),
        HOME: path.join(root, 'home'),
        TMPDIR: path.join(root, 'tmp'),
        BASH_ENV: path.join(root, 'bash-env.sh'),
        FENCE_DIR: root,
      };
    },
    check() {
      const blocked = fs.readFileSync(path.join(root, 'blocked'), 'utf8').trim();
      if (blocked !== '') throw new Error(`a signal was sent to a process that is not the test's: ${blocked}`);
      if (fs.readFileSync(path.join(root, 'loaded'), 'utf8') === '') {
        throw new Error('the fence was not loaded: bash did not read BASH_ENV, so its kill was the real one');
      }
    },
  };
}

export function makeBox(): Box {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'stop-owner-4919-')));
  roots.push(root);
  const box: Box = {
    root,
    here: path.join(root, 'repo'),
    there: path.join(root, 'repo-2'),
    bin: path.join(root, 'bin'),
    fence: path.join(root, 'fence'),
    procs: new Map(),
  };
  for (const dir of [box.bin, box.fence, box.there, path.join(root, 'home'), path.join(root, 'tmp')]) fs.mkdirSync(dir);
  for (const dir of ['scripts/lib', 'logs', 'dist/server']) fs.mkdirSync(path.join(box.here, dir), { recursive: true });
  for (const name of SCRIPTS) {
    const copy = path.join(box.here, 'scripts', name);
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts', name), copy);
    fs.chmodSync(copy, 0o755);
  }
  fs.writeFileSync(path.join(box.here, 'dist/server/server.js'), '// stub\n');
  fs.writeFileSync(path.join(root, 'proc.cjs'), PROC_JS);
  fs.writeFileSync(path.join(root, 'hide-cwd.cjs'), HIDE_CWD_JS);
  installFence(root, box.bin, box.fence);
  executable(path.join(box.bin, 'lsof'), LSOF);
  executable(path.join(box.bin, 'ps'), PS);
  executable(path.join(box.bin, 'npm'), '#!/bin/bash\necho "npm $*" >> "$FENCE_DIR/calls"\n');
  // The fixed waits of the start and restart scripts, not the steps of 0.1 in which a stop waits.
  executable(path.join(box.bin, 'sleep'), '#!/bin/bash\ncase "$1" in [123]) set -- 0.1 ;; esac\nexec /bin/sleep "$1"\n');
  fs.symlinkSync(process.execPath, path.join(box.bin, 'node'));
  return box;
}

export function addPm2(box: Box, list: string): void {
  executable(path.join(box.bin, 'pm2'), `#!/bin/bash\necho "pm2 $*" >> "$FENCE_DIR/calls"\n[ "$1" != list ] || echo "${list}"\n`);
}

export interface ProcSpec {
  cwd: string;
  /** Listen on this port; 0 for a free one. */
  listen?: number;
  host?: string;
  takes?: number;
  ignoreTerm?: boolean;
  /** On SIGTERM close the port at once, and exit this much later. */
  exitAfterTermMs?: number;
  child?: ProcSpec;
  /** A second child, on the list as `sibling`. */
  sibling?: ProcSpec;
  /** Exit as soon as `child` does. */
  endsWithChild?: boolean;
  /** Go to `dir` when the file `cue` appears, and answer with `<cue>.done`. */
  movesTo?: { cue: string; dir: string };
}

interface ProcAnswer {
  pid: number;
  port?: number;
  child?: ProcAnswer;
  sibling?: ProcAnswer;
}

/** Starts a process and puts it, and its child under `childName`, on the list of what may be signalled. */
export async function start(box: Box, name: string, spec: ProcSpec, childName = 'child'): Promise<{ pid: number; port: number }> {
  const child = spawn(process.execPath, [path.join(box.root, 'proc.cjs')], {
    cwd: spec.cwd,
    env: { NODE_ENV: 'test', PATH: SYSTEM_PATH, PROC_SPEC: JSON.stringify(spec) },
    stdio: ['ignore', 'pipe', 'inherit'],
    detached: true,
  });
  children.push(child);
  const [text] = (await once(child.stdout!, 'data')) as [Buffer];
  const answer = JSON.parse(String(text)) as ProcAnswer;
  box.procs.set(name, answer.pid);
  if (answer.child) box.procs.set(childName, answer.child.pid);
  if (answer.child?.child) box.procs.set('grandchild', answer.child.child.pid);
  if (answer.sibling) box.procs.set('sibling', answer.sibling.pid);
  const started = [answer, answer.child, answer.child?.child, answer.sibling].flatMap((one) => (one ? [fixtureOf(one.pid)] : []));
  fixtures.push(...started);
  fs.appendFileSync(path.join(box.fence, 'allowed'), allowedLines(started));
  return { pid: answer.pid, port: answer.port ?? answer.child?.port ?? 0 };
}

/** A port nobody listens on: bound, read back, released. */
export async function freePort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  server.close();
  await once(server, 'close');
  return FORBIDDEN_PORTS.includes(port) ? freePort() : port;
}

export const pidFileOf = (box: Box): string => path.join(box.here, 'logs/server.pid');

export function writePidFile(box: Box, pid: number, ageSeconds = 0): void {
  fs.writeFileSync(pidFileOf(box), `${pid}\n`);
  const at = Date.now() / 1000 - ageSeconds;
  fs.utimesSync(pidFileOf(box), at, at);
}

const linesOf = (box: Box, name: string): string[] =>
  fs.readFileSync(path.join(box.fence, name), 'utf8').split('\n').filter(Boolean);

export const callsOf = (box: Box): string[] => linesOf(box, 'calls');
/** `<signal> <pid>` in the order they were sent. */
export const sentTo = (box: Box): string[] => linesOf(box, 'sent');

export function signalledNames(box: Box): string[] {
  const pids = new Set(sentTo(box).map((line) => Number(line.split(' ')[1])));
  return [...box.procs].filter(([, pid]) => pids.has(pid)).map(([name]) => name).sort();
}

/** Who is still running. One that was signalled gets a moment to be reaped by its parent. */
export async function aliveNames(box: Box): Promise<string[]> {
  const signalled = signalledNames(box);
  const deadline = Date.now() + 3_000;
  while (signalled.some((name) => pidAlive(box.procs.get(name)!)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return [...box.procs].filter(([, pid]) => pidAlive(pid)).map(([name]) => name).sort();
}

export interface RunOptions {
  /** `default`: no port at all in the environment. Only together with `fakeListener`. */
  port: number | 'default';
  /** Port 3000 as the fake `lsof` tells it; the machine's ports are not read. */
  fakeListener?: number;
  cwd?: string;
  env?: Record<string, string>;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  screen: string;
}

/** The only way these tests run a script. `command` is given to bash in the box's checkout. */
export async function runIn(box: Box, command: string, options: RunOptions): Promise<RunResult> {
  const { port, fakeListener } = options;
  if (port === 'default' ? fakeListener === undefined : isForbidden(port)) {
    throw new Error(`refusing to run "${command}" for port ${String(port)}`);
  }
  if (options.env && ['PATH', 'BASH_ENV', 'FENCE_DIR', 'CM_PORT', 'MCBD_PORT', 'FAKE_LISTENERS'].some((key) => key in options.env!)) {
    throw new Error('the fence and the port are not for a test to replace');
  }
  const child = spawn('/bin/bash', ['-c', command], {
    cwd: options.cwd ?? box.here,
    env: {
      NODE_ENV: 'test',
      ...options.env,
      PATH: `${box.bin}:${SYSTEM_PATH}`,
      HOME: path.join(box.root, 'home'),
      TMPDIR: path.join(box.root, 'tmp'),
      BASH_ENV: path.join(box.root, 'bash-env.sh'),
      FENCE_DIR: box.fence,
      ...(port === 'default' ? { FAKE_LISTENERS: `3000=${fakeListener}` } : { CM_PORT: String(port) }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += String(chunk)));
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  const [code] = (await once(child, 'close')) as [number | null];
  const blocked = linesOf(box, 'blocked');
  if (blocked.length > 0) throw new Error(`a signal was sent to a process that is not the test's: ${blocked.join('; ')}`);
  return { code, stdout, stderr, screen: stdout + stderr };
}

/** The environment in which the directory of `pid` cannot be read. */
export const unreadable = (box: Box, pid: number): Record<string, string> => ({
  UNREADABLE: String(pid),
  ...(process.platform === 'linux' ? { NODE_OPTIONS: `--require ${path.join(box.root, 'hide-cwd.cjs')}` } : {}),
});

/** Changes a script of the box; a change that does not land is a fault of the test. */
export function mutate(box: Box, name: string, from: string, to: string): void {
  const file = path.join(box.here, 'scripts', name);
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`the mutation did not land in ${name}: ${from}`);
  // A function: in a string, `$'` would stand for the text that follows.
  fs.writeFileSync(file, text.replaceAll(from, () => to));
}

export interface Scene {
  port: number;
  /** The other port, where the scene has one. */
  otherPort?: number;
  env?: Record<string, string>;
}

/** Puts the box into one situation of the table (stop-owner-4919.oracle.ts says what each one is). */
export const SCENES: Record<string, (box: Box) => Promise<Scene>> = {
  async '1 ours on P, named by the file'(box) {
    const parent = await start(box, 'parent', { cwd: box.here, child: { cwd: box.here, listen: 0 } });
    writePidFile(box, parent.pid);
    return { port: parent.port };
  },
  async '2 a stranger on P, no file'(box) {
    return { port: (await start(box, 'stranger', { cwd: box.there, listen: 0 })).port };
  },
  async '3 ours and a stranger on P'(box) {
    const { port } = await start(box, 'ours', { cwd: box.here, listen: 0 });
    await start(box, 'stranger', { cwd: box.there, listen: port, host: process.platform === 'linux' ? '127.0.0.2' : '::1' });
    return { port };
  },
  async '4 on P, a process whose directory cannot be read'(box) {
    const { pid, port } = await start(box, 'unknown', { cwd: box.here, listen: 0 });
    return { port, env: unreadable(box, pid) };
  },
  async '5 nobody on P, ours on Q'(box) {
    const parent = await start(box, 'parent', { cwd: box.here, child: { cwd: box.here, listen: 0 } });
    writePidFile(box, parent.pid);
    return { port: await freePort(), otherPort: parent.port };
  },
  async '6 ours on P, the file names ours on Q'(box) {
    const parent = await start(box, 'parent', { cwd: box.here, child: { cwd: box.here, listen: 0 } });
    writePidFile(box, parent.pid);
    return { port: (await start(box, 'ours', { cwd: box.here, listen: 0 })).port, otherPort: parent.port };
  },
  async '7 a stranger on P, the file names ours on Q'(box) {
    const parent = await start(box, 'parent', { cwd: box.here, child: { cwd: box.here, listen: 0 } });
    writePidFile(box, parent.pid);
    return { port: (await start(box, 'stranger', { cwd: box.there, listen: 0 })).port };
  },
  async '7 a stranger on P, the file names ours on no port'(box) {
    writePidFile(box, (await start(box, 'parent', { cwd: box.here })).pid);
    return { port: (await start(box, 'stranger', { cwd: box.there, listen: 0 })).port };
  },
  async '8 nobody on P, the file names ours on no port'(box) {
    writePidFile(box, (await start(box, 'parent', { cwd: box.here })).pid);
    return { port: await freePort() };
  },
  async '9 nobody on P, the file names an ended process'(box) {
    writePidFile(box, spawnSync('/usr/bin/true').pid);
    return { port: await freePort() };
  },
  async '9 nobody on P, the number in the file was used again'(box) {
    // It runs from this very checkout, as an agent's shell does: only its start tells it from the server.
    writePidFile(box, (await start(box, 'unrelated', { cwd: box.here })).pid, 3600);
    return { port: await freePort() };
  },
  async '10 nobody on P, the file names a stranger'(box) {
    writePidFile(box, (await start(box, 'stranger', { cwd: box.there })).pid);
    return { port: await freePort() };
  },
  async '10 nobody on P, the file names one that cannot be read'(box) {
    const { pid } = await start(box, 'unknown', { cwd: box.here });
    writePidFile(box, pid);
    return { port: await freePort(), env: unreadable(box, pid) };
  },
  async '10 ours on P, the file names a stranger'(box) {
    writePidFile(box, (await start(box, 'stranger', { cwd: box.there })).pid);
    return { port: (await start(box, 'ours', { cwd: box.here, listen: 0 })).port };
  },
  async '11 nobody on P, no file'() {
    return { port: await freePort() };
  },
  async '12 a stranger takes P after the stop'(box) {
    const { port } = await start(box, 'ours', { cwd: box.here, listen: 0, exitAfterTermMs: 1000 });
    await start(box, 'stranger', { cwd: box.there, takes: port });
    return { port };
  },
};

/** Runs one of the two stop scripts and reads off what the table is about. */
export async function observe(box: Box, script: string, scene: Scene) {
  const hadFile = fs.existsSync(pidFileOf(box));
  const { code, screen } = await runIn(box, `./scripts/${script}`, { port: scene.port, env: scene.env });
  const lines = screen.split('\n');
  const where = (name: string): string => (name === 'unknown' ? 'could not be read' : box.there);
  const named = (['stranger', 'unknown'] as const).filter((name) =>
    lines.some((line) => new RegExp(`\\b${box.procs.get(name)}\\b`).test(line) && line.includes(where(name))),
  );
  return {
    signalled: signalledNames(box),
    alive: await aliveNames(box),
    exit: code ?? -1,
    pidFile: hadFile ? (fs.existsSync(pidFileOf(box)) ? ('kept' as const) : ('removed' as const)) : ('none' as const),
    named: [...named] as string[],
    tellsQ: scene.otherPort !== undefined && screen.includes(`CM_PORT=${scene.otherPort} ./scripts/stop-server.sh`),
  };
}
