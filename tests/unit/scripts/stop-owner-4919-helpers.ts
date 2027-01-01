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
if (spec.endsOn) setInterval(() => { if (require('node:fs').existsSync(spec.endsOn)) process.exit(0); }, 20);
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
} else if (spec.connects !== undefined) {
  net.connect(spec.connects, '127.0.0.1', () => ready()).on('error', () => {});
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
  try {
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
    const ended = fixtures.splice(0);
    endFixtures(ended);
    if (claims.size > 0) await untilEnded(ended);
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  } finally {
    // Last: until its processes are gone, the port of the Issue may still be in use.
    // The first one taken goes last: it may be the turn of `raceNumbers`.
    for (const issue of [...claims.keys()].reverse()) await releaseIssue(issue);
  }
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
  // Issue #5054: this box is for the stop scripts; the check of open tasks is a stand-in, seen to by the 5054 tests.
  executable(path.join(box.here, 'scripts/check-open-tasks.sh'), '#!/bin/bash\nexit 0\n');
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
  /** Exit, without any signal, when this file appears. */
  endsOn?: string;
  /** Hold a connection to this port, as a client. */
  connects?: number;
  /** What macOS shows as `comm`; without it that is the full path of node. */
  argv0?: string;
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
    argv0: spec.argv0,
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

// ---------------------------------------------------------------------------
// Issue #4919: the box and the fence of `/worktree-cleanup`
// ---------------------------------------------------------------------------
// The cleanup looks at port 3000 by itself, whatever the test asks for. So `runCleanup` is the one way to
// run it, and it does not begin without an answer about 3000 that the test made up. No tool of the box
// hands a question about 3000 or 60301 to the real lsof, and commandmate, tmux and curl are never the real ones.

/** The words a cleanup may not have on its screen, nor in its text. */
const STOP_ADVICE: readonly (readonly [string, RegExp])[] = [
  ['stop.sh', /\bstop\.sh\b/],
  ['stop-server.sh', /\bstop-server\.sh\b/],
  ['kill', /\bkill\b/],
];

const COMMANDMATE_INSTALLED = onSystemPath('commandmate');
/** Without the fake one, `commandmate` would be a real one on such a machine. */
export const CANNOT_HIDE_COMMANDMATE = COMMANDMATE_INSTALLED;
export const SKIP_CLEANUP = SKIP || !onSystemPath('git');
export const ZSH = ['/bin/zsh', '/usr/bin/zsh'].find((file) => fs.existsSync(file));

/**
 * The fence, with one thing added before it: a signal named in `refuse` (`<TERM|KILL|0> <pid>`), to a process
 * on the list, fails and is written to `refused`. Everything else goes to the fence as it is.
 */
const CLEANUP_FENCE = `${FENCE}
cleanup_kill() {
  local flag="" name=TERM arg start rc=0
  case "$1" in
    -0|-[A-Z]*|-9|-15) flag=$1; shift ;;
  esac
  [ "$1" = "--" ] && shift
  case "$flag" in
    -0) name=0 ;;
    -9|-KILL|-SIGKILL) name=KILL ;;
    ""|-15|-TERM|-SIGTERM) name=TERM ;;
    *) name=other ;;
  esac
  for arg in "$@"; do
    start=$(LC_ALL=C TZ=UTC0 /bin/ps -o lstart= -p "$arg" 2>/dev/null | tr -s ' ' | sed -e 's/^ //' -e 's/ $//')
    if [ -n "$start" ] && grep -qxF -e "$name $arg" "$FENCE_DIR/refuse" && grep -qxF -e "$arg $start" "$FENCE_DIR/allowed"; then
      echo "$name $arg" >> "$FENCE_DIR/refused"
      rc=1
    else
      fenced_kill $flag -- "$arg" || rc=1
    fi
  done
  return $rc
}
`;
/** `loaded-by`: which bash read it. The fake tools are bash scripts too, so that one did says nothing. */
const CLEANUP_BASH_ENV = `${CLEANUP_FENCE}
kill() { cleanup_kill "$@"; }
echo loaded >> "$FENCE_DIR/loaded"
/bin/ps -ww -o args= -p $$ >> "$FENCE_DIR/loaded-by"
`;

const withPreamble = (script: string, preamble: string): string =>
  script.replace('#!/bin/bash\n', () => `#!/bin/bash\n${preamble}`);

/**
 * Only the forms that are listed here are answered. Port 3000 is what FAKE_3000 says (`nobody`, `fails`, or PIDs), the
 * port of the Issue is real, and any other question about ports is written to `unknown` and fails.
 */
const CLEANUP_LSOF = withPreamble(
  LSOF,
  `unknown() {
  echo "lsof $*" >> "$FENCE_DIR/unknown"
  echo 'lsof: the fence does not know this form' >&2
  exit 1
}
port="" pids=false joined=false every=false value=""
for arg in "$@"; do
  if [ -n "$value" ]; then
    case "$value" in
      -i)
        case "$arg" in
          :*) [ -z "$port" ] || unknown "$@"; port=\${arg#:} ;;
          *) unknown "$@" ;;
        esac ;;
      -d) [ "$arg" = cwd ] || unknown "$@" ;;
      -p) case "$arg" in ""|*[!0-9,]*) unknown "$@" ;; esac ;; # "^1" would be everyone but 1
    esac
    value=""
    continue
  fi
  case "$arg" in
    -i|-d|-F) value=$arg ;;
    -p) value=$arg; pids=true ;;
    -iTCP:*) [ -z "$port" ] || unknown "$@"; port=\${arg#-iTCP:} ;;
    -iTCP) every=true ;;
    -a) joined=true ;;
    -nP|-n|-P|-t|-w|+w|-sTCP:LISTEN|-F*) ;;
    *) unknown "$@" ;;
  esac
done
if [ -n "$port" ]; then
  [ "$every" = false ] || unknown "$@"
  echo "$port" >> "$FENCE_DIR/asked"
  if [ "$port" = 3000 ]; then
    [ -n "$FAKE_3000" ] && [ "$pids" = false ] || unknown "$@"
    [ "$FAKE_3000" != nobody ] || exit 1
    [ "$FAKE_3000" != fails ] || exit 2
    printf '%s\\n' $FAKE_3000
    exit 0
  fi
  [ -n "$CLEANUP_PORT" ] && [ "$port" = "$CLEANUP_PORT" ] || unknown "$@"
  case " $* " in
    *" -i :"*) [ "$FAIL_PORTS" != port/silent ] || exit 2 ;;
  esac
elif [ "$every" = true ]; then
  [ "$joined" = true ] && [ "$pids" = true ] || unknown "$@"
else
  [ "$pids" = true ] || unknown "$@"
fi
`,
);

/** PS_START: the start time alone cannot be read. PS_LIST: the list of all processes cannot be read. */
const CLEANUP_PS = withPreamble(
  PS,
  `case " $* " in
  *stat=*) ;;
  *lstart=*)
    [ "$PS_START" != fails ] || exit 1
    [ "$PS_START" != empty ] || exit 0 ;;
esac
case " $* " in
  *" -p "*) ;;
  *)
    [ "$PS_LIST" != fails ] || exit 1
    if [ "$PS_LIST" = fails-after-cli ] && [ -s "$FENCE_DIR/commandmate" ]; then exit 1; fi ;;
esac
`,
);

/** Real, but it takes nothing away: `worktree remove` is written down as done, other changes are refused. */
const CLEANUP_GIT = `#!/bin/bash
forbidden() { echo "git $*" >> "$FENCE_DIR/forbidden"; exit 1; }
words=("$@")
at=0
base=$PWD
while [ "$at" -lt "$#" ]; do
  case "\${words[$at]}" in
    -C) base=$(cd "$base" && cd "\${words[$((at + 1))]}" && pwd -P); at=$((at + 2)) ;;
    -c|--git-dir|--work-tree|--namespace) at=$((at + 2)) ;;
    -*) at=$((at + 1)) ;;
    *) break ;;
  esac
done
case "\${words[$at]}" in
  worktree)
    case "\${words[$((at + 1))]}" in
      list) ;;
      remove)
        for word in "\${words[@]:$((at + 2))}"; do
          case "$word" in -*) continue ;; esac
          (cd "$base" && cd "$word" && pwd -P) >> "$FENCE_DIR/removed" 2>/dev/null || echo "$word" >> "$FENCE_DIR/removed"
        done
        exit 0 ;;
      *) forbidden "$@" ;;
    esac ;;
  branch)
    for word in "\${words[@]:$((at + 1))}"; do
      case "$word" in
        --delete|-[dD]|-[!-]*[dD]*) forbidden "$@" ;;
      esac
    done ;;
esac
case " $* " in
  *" --git-common-dir "*) [ -z "$NO_COMMON_DIR" ] || exit 128 ;;
esac
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
PATH=${SYSTEM_PATH}
exec git "$@"
`;

/** Does what the row says and no more. A process is ended by a file it watches for, not by a signal. */
const CLEANUP_COMMANDMATE = `#!/bin/bash
echo "$*" >> "$FENCE_DIR/commandmate"
[ "$*" = "stop --issue $CLEANUP_ISSUE" ] || exit 2
if [ -n "$CLI_ENDS" ]; then
  touch "$FENCE_DIR/end"
  for _ in $(seq 100); do
    case "$(/bin/ps -o stat= -p "$CLI_ENDS" 2>/dev/null)" in
      ""|*Z*) break ;;
    esac
    /bin/sleep 0.05
  done
fi
[ -z "$CLI_REMOVES" ] || rm -f "\${FENCE_DIR%/fence}/home/.commandmate/pids/$CLEANUP_ISSUE.pid"
exit "\${CLI_EXIT:-0}"
`;

const neverCalled = (name: string): string => `#!/bin/bash\necho "${name} $*" >> "$FENCE_DIR/forbidden"\nexit 1\n`;

const CLEANUP_TOOLS: Record<string, string> = {
  kill: `#!/bin/bash\n${CLEANUP_FENCE}\ncleanup_kill "$@"\n`,
  lsof: CLEANUP_LSOF,
  ps: CLEANUP_PS,
  git: CLEANUP_GIT,
  commandmate: CLEANUP_COMMANDMATE,
  tmux: neverCalled('tmux'),
  curl: neverCalled('curl'),
};

/** Goes before a block: whatever the start-up files of the shell did, PATH still leads to the box. */
const BLOCK_GUARD = `for fenced in lsof ps git commandmate tmux curl; do
  [ "$(command -v "$fenced")" = "$FENCE_BIN/$fenced" ] || { echo "PATH leads to another $fenced" >> "$FENCE_DIR/unknown"; exit 97; }
done
`;

/** What would get past the fence. Looked for in the whole text, comments included. */
const WAYS_OUT: readonly RegExp[] = [
  /\b(?:command|builtin)\s+kill\b/,
  /\/bin\/kill\b/,
  /\benable\s+-n\b/,
  /\bpkill\b/,
  /\bkillall\b/,
  /\btmux\s+kill/,
  /\/(?:lsof|ps|git|commandmate)(?![\w.-])/,
  /\benv\s+-(?:i\b|\s)/,
  /BASH_ENV/,
  /(?<!\w)PATH=/,
  /(?<!\w)HOME=/,
  /\blaunchctl\b/,
];
/** The same, for what is also an ordinary word: lines of comment are passed over. */
const WAYS_OUT_IN_CODE: readonly RegExp[] = [
  /\bcommand\s+-p\b/,
  /\bunset\b.*\bkill\b/,
  /(?:^|[\s;|&(/])(?:sh|dash|ksh)\s/,
  /\bbash\s+(?:-p|--posix)\b/,
  /\bexec\s+-c/,
  /\/(?:tmux|curl)(?![\w.-])/,
  /\bprocess\.kill\b/,
  /\b(?:perl|python3?|ruby|osascript|npx|fuser|skill|systemctl)\b/,
];

/** The first way past the fence in this text, or null. */
export function wayOut(text: string): string | null {
  const code = text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  for (const [where, forms] of [[text, WAYS_OUT], [code, WAYS_OUT_IN_CODE]] as const) {
    for (const form of forms) {
      const found = form.exec(where);
      if (found) return found[0];
    }
  }
  return null;
}

export interface CleanupBox extends Box {
  issue: number;
  /** `3N`. null for an Issue that has none. */
  port: number | null;
  /** The worktree to be cleaned up; `here` is the checkout the cleanup is run from. */
  work: string;
  /** Another worktree: the name of `work` and one character more. */
  neighbour: string;
  /** Every directory that has a copy of the cleanup. */
  checkouts: string[];
}

const ENTRY = '.claude/lib/process-utils.sh';
export const entryOf = (checkout: string): string => path.join(checkout, ENTRY);
const FIXTURES = path.join(REPO_ROOT, 'tests/fixtures/worktree-cleanup-owner-4919');
/** What was there before the change, letter for letter. */
export const beforeChange = (name: 'process-utils' | 'worktree-cleanup'): string =>
  fs.readFileSync(path.join(FIXTURES, `${name}.before.txt`), 'utf8');

/** 31000-32767 for the Issues 1000-2767: not among the ports a system hands out by itself. */
export function portOfIssue(issue: number): number | null {
  if (issue > 9999) return null;
  if (issue < 1000 || issue > 2767) throw new Error(`refusing an Issue whose port is not one for these tests: ${issue}`);
  return Number(`3${issue}`);
}

async function canListen(port: number, host: string): Promise<boolean> {
  const server = net.createServer();
  try {
    server.listen(port, host);
    await once(server, 'listening');
  } catch (error) {
    // A machine without IPv6 has nobody there either.
    return ['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes((error as NodeJS.ErrnoException).code ?? '');
  }
  server.close();
  await once(server, 'close');
  return true;
}

/**
 * Every address first. macOS lets a narrower one be taken next to it, and whoever does that gets the connections
 * to it, so a look at 127.0.0.1 would cut into a server that is there; this order ends before that.
 */
const ADDRESSES = ['::', '0.0.0.0', '127.0.0.1', '::1'];

async function isFree(port: number, hosts: readonly string[] = ADDRESSES): Promise<boolean> {
  for (const host of hosts) if (!(await canListen(port, host))) return false;
  return true;
}

/**
 * The Issues this process holds. Test files run at the same time, and a number that one of them chose has no
 * listener yet, so "nobody listens on its port" does not keep another one from it. Its mark does: a second port,
 * 21000-22767, listened on for as long as the box is there. No mark can be left behind by a run that was cut
 * off, because the system closes it with the process; so nothing has to tell an old mark from a new one.
 */
const claims = new Map<number, net.Server>();

const markPortOf = (issue: number): number => {
  const port = portOfIssue(issue);
  if (port === null) throw new Error(`Issue ${issue} has no port, so there is nothing to hold`);
  return port - 10_000;
};

/**
 * Takes the Issue for this process; null when its mark is in use. Whoever has it is neither asked nor stopped,
 * be it a test or a stranger: the caller takes another number. Any other failure is not an answer, and throws.
 * The other addresses are looked at first, as macOS would give 127.0.0.1 away under a server that has them all.
 */
export async function claimIssue(issue: number): Promise<number | null> {
  const server = net.createServer((socket) => socket.destroy());
  const port = markPortOf(issue);
  if (!(await isFree(port, ADDRESSES.filter((host) => host !== '127.0.0.1')))) return null;
  try {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return null;
    throw error;
  }
  claims.set(issue, server);
  return issue;
}

export async function releaseIssue(issue: number): Promise<void> {
  const server = claims.get(issue);
  if (!server) return;
  claims.delete(issue);
  server.close();
  await once(server, 'close');
}

/** SIGKILL was sent; this waits for what it does. Bounded, as a process that stays is seen by the next look at its port. */
async function untilEnded(ended: readonly Fixture[]): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (ended.some((one) => isRunning(one.pid) && stillThere(one)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const usedIssues = new Set<number>();

/** Never given out by `freeIssue`: for the tests of the marks themselves. The first is the turn, see `raceNumbers`. */
const ISSUES_OF_THE_RACE: readonly number[] = Array.from({ length: 22 }, (_, i) => 2746 + i);

/**
 * The 21 numbers for a test of the marks. They are the same in every run, so a run in another worktree is waited
 * for: whoever holds the turn, until the end of its test, is the only one to use them.
 */
export async function raceNumbers(): Promise<number[]> {
  const [turn, ...issues] = ISSUES_OF_THE_RACE;
  const deadline = Date.now() + 20_000;
  while ((await claimIssue(turn)) === null) {
    if (Date.now() > deadline) throw new Error(`the mark of Issue ${turn} is still in use after 20 s: 別の走りか、よその待ち受けが在る`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const inUse: number[] = [];
  for (const issue of issues) if (!(await isFree(markPortOf(issue)))) inUse.push(issue);
  if (inUse.length > 0) throw new Error(`a process outside this test has the marks of the Issues ${inUse.join(', ')}`);
  return issues;
}

/** An Issue number that no other test holds and whose port nobody listens on, tried by listening there. */
export async function freeIssue(): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const issue = 1000 + Math.floor(Math.random() * (ISSUES_OF_THE_RACE[0] - 1000));
    if (usedIssues.has(issue)) continue;
    usedIssues.add(issue);
    if ((await claimIssue(issue)) === null) continue;
    if (await isFree(portOfIssue(issue)!)) return issue;
    await releaseIssue(issue);
  }
  throw new Error('no free port between 31000 and 32745: 別の試験が持っているか、待ち受けが在る');
}

/** Another process that takes marks by itself: `first` at once, the others when it is told to. For `raceNumbers` only. */
const RIVAL_JS = `
const net = require('node:net');
const { once } = require('node:events');
const { first, others } = JSON.parse(process.env.RIVAL_SPEC);
setTimeout(() => process.exit(0), ${LIFE_MS});
const take = (port) => new Promise((resolve, reject) => {
  const server = net.createServer((socket) => socket.destroy());
  server.once('error', (error) => (error.code === 'EADDRINUSE' ? resolve(false) : reject(error)));
  server.listen(port, '127.0.0.1', () => resolve(true));
});
const tell = (answer) => process.stdout.write(JSON.stringify(answer) + '\\n');
(async () => {
  tell(await take(first));
  await once(process.stdin, 'data');
  const taken = [];
  for (const port of others) if (await take(port)) taken.push(port);
  tell(taken);
})();
`;

export interface Rival {
  /** Whether it got the one it was to take at once. */
  hasFirst: boolean;
  /** Lets it begin with the others; the Issues it got. */
  race: () => Promise<number[]>;
  end: () => Promise<void>;
}

export async function startRival(first: number, others: readonly number[]): Promise<Rival> {
  const child = spawn(process.execPath, ['-e', RIVAL_JS], {
    env: { NODE_ENV: 'test', PATH: SYSTEM_PATH, RIVAL_SPEC: JSON.stringify({ first: markPortOf(first), others: others.map(markPortOf) }) },
    stdio: ['pipe', 'pipe', 'inherit'],
    detached: true,
  });
  children.push(child);
  const answer = async (): Promise<unknown> => JSON.parse(String(((await once(child.stdout, 'data')) as [Buffer])[0]));
  const hasFirst = (await answer()) as boolean;
  return {
    hasFirst,
    async race() {
      const taken = answer();
      child.stdin.write('go\n');
      const ports = (await taken) as number[];
      return others.filter((issue) => ports.includes(markPortOf(issue)));
    },
    async end() {
      const exit = once(child, 'exit');
      child.kill('SIGKILL');
      await exit;
    },
  };
}

function cleanupEnv(box: Box): Record<string, string> & { NODE_ENV: 'test' } {
  return {
    NODE_ENV: 'test',
    PATH: `${box.bin}:${SYSTEM_PATH}`,
    HOME: path.join(box.root, 'home'),
    TMPDIR: path.join(box.root, 'tmp'),
    BASH_ENV: path.join(box.root, 'bash-env.sh'),
    FENCE_DIR: box.fence,
    FENCE_BIN: box.bin,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

/**
 * Calls something of the product in the environment a run gets, PATH, language and time zone included, and puts
 * the environment of the tests back. Not for anything that waits: nobody else may run in between.
 */
export function inBoxEnv<T>(box: Box, call: () => T): T {
  const replace = (next: Record<string, string | undefined>): void => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, next);
  };
  const before = { ...process.env };
  try {
    replace(cleanupEnv(box));
    return call();
  } finally {
    replace(before);
  }
}

/** Real git, for the test itself to lay out the box; nothing of the user's configuration is read. */
function boxGit(box: Box, cwd: string, ...args: string[]): void {
  const env = { ...cleanupEnv(box), PATH: SYSTEM_PATH };
  const out = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (out.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${out.stderr}`);
}

/** A repository of its own. */
export function gitInit(box: Box, dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  boxGit(box, dir, 'init', '-q');
  boxGit(box, dir, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'base');
}

/** A linked worktree of `main`. */
export const gitLink = (box: Box, main: string, dir: string): void => boxGit(box, main, 'worktree', 'add', '-q', '--detach', dir);

/** Puts a copy of the cleanup, and of the two files it asks, into `dir`. */
export function installCleanup(box: CleanupBox, dir: string): void {
  for (const name of [ENTRY, 'scripts/lib/port-pids.sh', 'scripts/lib/live-checkout.cjs']) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, name), path.join(dir, name));
  }
  box.checkouts.push(dir);
}

/** `work: 'none'`: the row makes the worktree itself, or there is none. */
export async function makeCleanupBox(options: { issue?: number; work?: 'linked' | 'none' } = {}): Promise<CleanupBox> {
  const issue = options.issue ?? (await freeIssue());
  const base = makeBox();
  const work = path.join(base.root, `commandmate-issue-${issue}`);
  const box: CleanupBox = { ...base, issue, port: portOfIssue(issue), work, neighbour: `${work}0`, checkouts: [] };
  for (const name of ['refuse', 'refused', 'unknown', 'asked', 'removed', 'forbidden', 'commandmate', 'loaded-by']) {
    fs.writeFileSync(path.join(box.fence, name), '');
  }
  fs.writeFileSync(path.join(box.root, 'bash-env.sh'), CLEANUP_BASH_ENV);
  for (const [name, text] of Object.entries(CLEANUP_TOOLS)) executable(path.join(box.bin, name), text);
  gitInit(box, box.here);
  installCleanup(box, box.here);
  gitLink(box, box.here, box.neighbour);
  if (options.work !== 'none') gitLink(box, box.here, box.work);
  return box;
}

export interface CleanupOptions {
  /**
   * Who listens on port 3000, always made up. There is no default: a run without it does not begin.
   * `fails`: the look at 3000 alone fails, without a word.
   */
  on3000: 'nobody' | 'fails' | readonly number[];
  /** Another Issue than the box's. */
  issue?: number;
  cwd?: string;
  env?: Record<string, string>;
  /** What the fake `commandmate stop --issue N` does: which process it ends, and so on. */
  cli?: { ends?: number; removes?: boolean; exit?: number };
  /** Signals that fail, for a process on the list: `TERM 123`, `KILL 123`, `0 123`. */
  refuse?: readonly string[];
}

/** The entry with these arguments, or a block of the procedure. */
export type CleanupStep = { entry: readonly string[]; from?: string } | { block: string; shell?: 'bash' | 'zsh' };

/** All that a row may put into the environment. PATH, HOME and the like are not among it. */
const ROW_ENV = [
  'CM_STOP_GRACE_SECONDS', 'FAIL_PORTS', 'FAIL_FROM', 'UNREADABLE', 'NODE_OPTIONS', 'SS_LISTENER', 'NO_COMMON_DIR', 'PS_START', 'PS_LIST',
];

const isIn = (box: Box, file: string): boolean => `${fs.realpathSync.native(file)}/`.startsWith(`${box.root}/`);

/** Throws, before anything runs, when one part of the fence is not in place. */
function refuseUnlessFenced(box: CleanupBox, step: CleanupStep, options: CleanupOptions): void {
  const refuse = (why: string): never => {
    throw new Error(`refusing to run a cleanup: ${why}`);
  };
  if (options.on3000 === undefined) refuse('there is no answer about port 3000');
  if (options.on3000 !== 'nobody' && options.on3000 !== 'fails') {
    const own = new Set(box.procs.values());
    if (options.on3000.length === 0 || !options.on3000.every((pid) => own.has(pid))) refuse('port 3000 is not answered with processes of the test');
  }
  for (const key of Object.keys(options.env ?? {})) if (!ROW_ENV.includes(key)) refuse(`${key} is not for a test to set`);

  if (!`${box.root}/`.startsWith(`${fs.realpathSync.native(os.tmpdir())}/`)) refuse('the box is not in the temp directory');
  if (!isIn(box, options.cwd ?? box.here)) refuse('the directory is outside the box');
  const envFile = path.join(box.root, 'bash-env.sh');
  if (!isIn(box, envFile) || fs.readFileSync(envFile, 'utf8') !== CLEANUP_BASH_ENV) refuse('the fence was changed');
  for (const [name, text] of Object.entries(CLEANUP_TOOLS)) {
    const file = path.join(box.bin, name);
    if (name === 'commandmate' && !fs.existsSync(file) && !COMMANDMATE_INSTALLED) continue;
    if (!fs.existsSync(file) || !isIn(box, file) || fs.readFileSync(file, 'utf8') !== text) refuse(`the fake ${name} is not in place`);
  }

  if ('entry' in step) {
    const from = fs.realpathSync.native(step.from ?? box.here);
    if (!box.checkouts.some((dir) => fs.realpathSync.native(dir) === from)) refuse('there is no copy of the cleanup in that directory');
  }
  const texts = 'block' in step ? [step.block] : [];
  for (const dir of box.checkouts) {
    for (const name of [ENTRY, 'scripts/lib/port-pids.sh', 'scripts/lib/live-checkout.cjs']) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) continue;
      if (!isIn(box, file)) refuse(`${file} is not a copy in the box`);
      if (name.endsWith('.sh')) texts.push(fs.readFileSync(file, 'utf8'));
    }
  }
  for (const text of texts) {
    const found = wayOut(text);
    if (found !== null) refuse(`a way past the fence is in the text: ${found.trim()}`);
  }
  if ('block' in step && step.shell === 'zsh') {
    if (!ZSH) refuse('there is no zsh');
    if (/\bkill\b/.test(step.block)) refuse('zsh does not read the fence, and the word kill is in the text');
  }
}

let blocks = 0;

/** The only way these tests run the cleanup, or a block of its procedure. */
export async function runCleanup(box: CleanupBox, step: CleanupStep, options: CleanupOptions): Promise<RunResult> {
  refuseUnlessFenced(box, step, options);
  const issue = options.issue ?? box.issue;
  const zsh = 'block' in step && step.shell === 'zsh';
  let file: string;
  let args: string[];
  if ('block' in step) {
    file = path.join(box.root, `block-${(blocks += 1)}.sh`);
    fs.writeFileSync(file, BLOCK_GUARD + step.block);
    args = zsh ? ['-f', file] : [file];
  } else {
    file = entryOf(step.from ?? box.here);
    args = [file, 'stop-issue-servers', ...step.entry];
  }
  fs.writeFileSync(path.join(box.fence, 'loaded-by'), '');
  fs.writeFileSync(path.join(box.fence, 'refuse'), (options.refuse ?? []).map((line) => `${line}\n`).join(''));
  const { cli = {} } = options;
  const child = spawn(zsh ? ZSH! : '/bin/bash', args, {
    cwd: options.cwd ?? box.here,
    env: {
      ...options.env,
      ...cleanupEnv(box),
      ISSUE_NO: String(issue),
      CLEANUP_ISSUE: String(issue),
      CLEANUP_PORT: String(portOfIssue(issue) ?? ''),
      FAKE_3000: typeof options.on3000 === 'string' ? options.on3000 : options.on3000.join(' '),
      CLI_ENDS: String(cli.ends ?? ''),
      CLI_REMOVES: cli.removes ? 'yes' : '',
      CLI_EXIT: String(cli.exit ?? 0),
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
  const unknown = linesOf(box, 'unknown');
  if (unknown.length > 0) throw new Error(`the fence was asked what it does not know: ${unknown.join('; ')}`);
  const forbidden = linesOf(box, 'forbidden');
  if (forbidden.length > 0) throw new Error(`a tool was called that a cleanup has no use for: ${forbidden.join('; ')}`);
  // zsh does not read it. What has to is the bash that the procedure runs the entry with.
  const reader = zsh ? ENTRY : path.basename(file);
  if (!linesOf(box, 'loaded-by').some((line) => line.includes(reader))) {
    throw new Error(`the fence was not loaded by the bash that ran ${reader}, so its kill was the real one`);
  }
  return { code, stdout, stderr, screen: stdout + stderr };
}

/**
 * A process that nobody collects when it ends: its parent is a shell that became `sleep`. (node collects its
 * children at once.)
 */
export async function startUncollected(box: Box, name: string, spec: ProcSpec): Promise<{ pid: number }> {
  const child = spawn('/bin/bash', ['-c', '"$0" "$1" & exec /bin/sleep 60', process.execPath, path.join(box.root, 'proc.cjs')], {
    cwd: spec.cwd,
    env: { NODE_ENV: 'test', PATH: SYSTEM_PATH, PROC_SPEC: JSON.stringify(spec) },
    stdio: ['ignore', 'pipe', 'inherit'],
    detached: true,
  });
  children.push(child);
  const [text] = (await once(child.stdout!, 'data')) as [Buffer];
  const { pid } = JSON.parse(String(text)) as ProcAnswer;
  box.procs.set(name, pid);
  const started = [fixtureOf(pid)];
  fixtures.push(...started);
  fs.appendFileSync(path.join(box.fence, 'allowed'), allowedLines(started));
  return { pid };
}

/** The file on which a process with `endsOn` ends; the fake `commandmate` writes it. */
export const endCueOf = (box: Box): string => path.join(box.fence, 'end');

/** Running, as opposed to ended and only waiting to be collected. */
export function isRunning(pid: number): boolean {
  const state = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
  return state !== '' && !state.startsWith('Z');
}

/** The start time in the words the CLI writes down: read in the environment of the run, only trimmed. */
export const startTimeOf = (box: Box, pid: number): string =>
  spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: cleanupEnv(box) }).stdout.trim();

export const recordOf = (box: CleanupBox): string => path.join(box.root, 'home/.commandmate/pids', `${box.issue}.pid`);

export function writeRecord(box: CleanupBox, text: string, file = recordOf(box)): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** `declare -f` gives a function another name, and one in its place does something right after it. */
const HOOK = (step: string, action: string): string => `
HOOK_DONE=false
eval "$(declare -f ${step} | sed '1s/^${step}/${step}_as_it_is/')"
${step}() {
  ${step}_as_it_is "$@" || return $?
  [ "$HOOK_DONE" = false ] && [ -n "$STOP_LISTENERS" ] || return 0
  HOOK_DONE=true
  ${action}
}
`;

/**
 * Something happens right after the decision, or right after SIGTERM. `used again`: the kernel does not give
 * a number away on demand, so the decision is made to be about a process that began at another time; the last
 * look would meet the same process, and answers "nobody". `cue`: the file for `movesTo`.
 */
export function happensAfter(box: Box, step: 'decide_stop' | 'signal_targets', what: 'used again' | { cue: string }): void {
  const text =
    what === 'used again'
      ? `${HOOK(step, `STOP_JUDGED=$(printf '%s\\n' "$STOP_JUDGED" | sed 's/ .*/ 1/')`)}
eval "$(declare -f find_listen_pids_by_port | sed '1s/^find_listen_pids_by_port/find_listen_pids_as_it_is/')"
find_listen_pids_by_port() { [ "$HOOK_DONE" = true ] || find_listen_pids_as_it_is "$@"; }
`
      : HOOK(step, `touch '${what.cue}'; for _ in $(seq 100); do [ ! -e '${what.cue}.done' ] || break; /bin/sleep 0.05; done`);
  fs.appendFileSync(path.join(box.here, 'scripts/lib/port-pids.sh'), text);
}

const SIGNAL_NAMES: Record<string, string> = { '9': 'KILL', '15': 'TERM' };

/** `TERM ours` for each signal, in order, from one of the lists of the fence. */
function namedSignals(box: Box, list: 'sent' | 'refused'): string[] {
  const names = new Map([...box.procs].map(([name, pid]) => [String(pid), name]));
  return linesOf(box, list).flatMap((line) => {
    const [signal, pid] = line.replace(/^-(?:SIG)?/, '').split(' ');
    if (signal === '0') return [];
    return [[SIGNAL_NAMES[signal] ?? signal, names.get(pid) ?? pid].join(' ')];
  });
}

export async function runningNames(box: Box): Promise<string[]> {
  const signalled = signalledNames(box);
  const deadline = Date.now() + 3_000;
  while (signalled.some((name) => isRunning(box.procs.get(name)!)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return [...box.procs].filter(([, pid]) => isRunning(pid)).map(([name]) => name).sort();
}

/** The ports that were asked about, each once. */
export const askedPorts = (box: Box): string[] => [...new Set(linesOf(box, 'asked'))].sort();
/** The directories `git worktree remove` was called for. */
export const removedDirs = (box: Box): string[] => linesOf(box, 'removed');
/** How often the last run called the entry for this Issue, in the words the procedure is to use. */
export const timesEntered = (box: Box, issue: number): number =>
  linesOf(box, 'loaded-by').filter((line) => line.trimEnd().endsWith(`${ENTRY} stop-issue-servers ${issue}`)).length;

export interface CleanupScene extends CleanupOptions {
  /** Whose PID must be on the screen, and what must be on the same line: where it runs, or why it is not known. */
  asks?: readonly { name: string; beside?: string }[];
}

export type SafeLine = 'last' | 'elsewhere' | 'absent';

export function safeLine(result: RunResult, issue: number | string): SafeLine {
  if (result.stdout.replace(/\n$/, '').split('\n').pop() === `SAFE_TO_REMOVE issue=${issue}`) return 'last';
  return result.screen.includes('SAFE_TO_REMOVE') ? 'elsewhere' : 'absent';
}

/** Runs the cleanup and reads off all that the tables are about. The screen is not part of the answer. */
export async function observeCleanup(box: CleanupBox, scene: CleanupScene, step: CleanupStep = { entry: [String(box.issue)] }) {
  const hadRecord = fs.existsSync(recordOf(box));
  const result = await runCleanup(box, step, scene);
  const lines = result.screen.split('\n');
  const isShown = (name: string, beside = ''): boolean =>
    lines.some((line) => new RegExp(`\\b${box.procs.get(name)}\\b`).test(line) && line.includes(beside));
  return {
    screen: result.screen,
    answer: {
      signals: namedSignals(box, 'sent'),
      refused: namedSignals(box, 'refused'),
      alive: await runningNames(box),
      exit: result.code ?? -1,
      safe: safeLine(result, scene.issue ?? box.issue),
      shown: (scene.asks ?? []).filter(({ name, beside }) => isShown(name, beside)).map(({ name }) => name),
      advises: STOP_ADVICE.filter(([, form]) => form.test(result.screen)).map(([word]) => word),
      called: linesOf(box, 'commandmate').map((line) => line.replace(new RegExp(`\\b${box.issue}\\b`), 'N')),
      record: hadRecord ? (fs.existsSync(recordOf(box)) ? ('kept' as const) : ('removed' as const)) : ('none' as const),
    },
  };
}
