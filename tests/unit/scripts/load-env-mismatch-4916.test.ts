/**
 * Issue #4916 — inherited CM_DB_PATH / CM_ROOT_DIR must stop a stop/start
 * before the server is touched.
 *
 * The default tmux server carries the CM_DB_PATH / CM_ROOT_DIR / CM_PORT of
 * whichever CommandMate started first in it. An agent shell inherits them, and
 * scripts/load-env.sh does not overwrite variables that are already set, so an
 * inherited value silently beat `.env`. On 2026-12-21 `/rebuild` stopped the
 * other server and started this one against the other server's database.
 *
 * Everything below runs a copy of the scripts inside os.tmpdir() with fake
 * kill/lsof/npm/pm2/... on PATH and a BASH_ENV kill function. No real server,
 * port 3000/60301, tmux session, ~/.commandmate or data/db.sqlite is touched.
 *
 * @vitest-environment node
 */
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  assertSubprocessCompleted,
} from '@tests/helpers/real-shell-budget';
import { removeTempDir } from '@tests/helpers/temp-dir';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const MINIMAL_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
const SECRET = 'SECRET_SENTINEL';
const PID_LOG_MARKER = 'LOG_SENTINEL\n';

type EnvOverrides = Record<string, string | undefined>;

const tempDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const child of spawnedChildren.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 1000);
      child.once('exit', finish);
      try {
        child.kill('SIGKILL');
      } catch {
        finish();
      }
    });
  }
  for (const dir of tempDirs.splice(0)) removeTempDir(dir);
});

// =============================================================================
// Fake tools (all calls are appended to $FAKE_LOG)
// =============================================================================

const BASH_ENV_KILL = `
kill() {
  printf 'kill %s\\n' "$*" >> "$FAKE_LOG"
  if [ "$1" = "-0" ]; then
    _cm_pid="$2"
    if [ -f "$FAKE_STATE_DIR/killed" ] && grep -qx -- "$_cm_pid" "$FAKE_STATE_DIR/killed"; then
      return 1
    fi
    case " \${FAKE_KILL_ALIVE_PIDS:-} " in
      *" $_cm_pid "*) return 0 ;;
    esac
    if [ "\${FAKE_KILL_DEFAULT_ALIVE:-0}" = "1" ]; then
      return 0
    fi
    return 1
  fi
  for _cm_arg in "$@"; do
    case "$_cm_arg" in
      --|-9|-15|-TERM|-KILL|-HUP|-INT) ;;
      -[0-9]*)
        _cm_target="\${_cm_arg#-}"
        printf '%s\\n' "$_cm_target" >> "$FAKE_STATE_DIR/killed"
        ;;
      -*) ;;
      *) printf '%s\\n' "$_cm_arg" >> "$FAKE_STATE_DIR/killed" ;;
    esac
  done
  return 0
}
`;

const FAKE_KILL = `#!/bin/bash
printf 'kill %s\\n' "$*" >> "$FAKE_LOG"
if [ "$1" = "-0" ]; then
  _cm_pid="$2"
  if [ -f "$FAKE_STATE_DIR/killed" ] && grep -qx -- "$_cm_pid" "$FAKE_STATE_DIR/killed"; then
    exit 1
  fi
  case " \${FAKE_KILL_ALIVE_PIDS:-} " in
    *" $_cm_pid "*) exit 0 ;;
  esac
  if [ "\${FAKE_KILL_DEFAULT_ALIVE:-0}" = "1" ]; then
    exit 0
  fi
  exit 1
fi
for _cm_arg in "$@"; do
  case "$_cm_arg" in
    --|-9|-15|-TERM|-KILL|-HUP|-INT) ;;
    -[0-9]*)
      _cm_target="\${_cm_arg#-}"
      printf '%s\\n' "$_cm_target" >> "$FAKE_STATE_DIR/killed"
      ;;
    -*) ;;
    *) printf '%s\\n' "$_cm_arg" >> "$FAKE_STATE_DIR/killed" ;;
  esac
done
exit 0
`;

const FAKE_LSOF = `#!/bin/bash
printf 'lsof %s\\n' "$*" >> "$FAKE_LOG"
case " $* " in
  # Issue #4919: where an idle child of this test runs is the truth.
  *" -d cwd "*) PATH=/usr/sbin:/usr/bin:/sbin:/bin exec lsof "$@" ;;
esac
if [ -n "\${FAKE_LSOF_ENV_LOG:-}" ]; then
  printf 'lsof CM_DB_PATH=%s|CM_ROOT_DIR=%s\\n' "\${CM_DB_PATH-}" "\${CM_ROOT_DIR-}" >> "$FAKE_LSOF_ENV_LOG"
fi
_cm_port=""
for _cm_a in "$@"; do
  case "$_cm_a" in
    -iTCP:*) _cm_port="\${_cm_a#-iTCP:}" ;;
  esac
done
_cm_printed=""
if [ -n "\${FAKE_LSOF_MAP:-}" ]; then
  while IFS=: read -r _cm_mp _cm_mp_pid; do
    [ -n "$_cm_mp" ] || continue
    [ "$_cm_mp" = "$_cm_port" ] || continue
    if [ -f "$FAKE_STATE_DIR/killed" ] && grep -qx -- "$_cm_mp_pid" "$FAKE_STATE_DIR/killed"; then
      continue
    fi
    printf '%s\\n' "$_cm_mp_pid"
    _cm_printed=1
  done <<EOF
\${FAKE_LSOF_MAP}
EOF
elif [ -n "\${FAKE_LSOF_PORT:-}" ] && [ "$_cm_port" = "$FAKE_LSOF_PORT" ] && [ -n "\${FAKE_LSOF_PIDS:-}" ]; then
  for _cm_p in $FAKE_LSOF_PIDS; do
    if [ -f "$FAKE_STATE_DIR/killed" ] && grep -qx -- "$_cm_p" "$FAKE_STATE_DIR/killed"; then
      continue
    fi
    printf '%s\\n' "$_cm_p"
    _cm_printed=1
  done
fi
if [ -z "$_cm_printed" ] && [ -n "\${FAKE_LSOF_PORT:-}" ] && [ "$_cm_port" = "$FAKE_LSOF_PORT" ] && [ -r logs/server.pid ]; then
  _cm_started=$(head -1 logs/server.pid 2>/dev/null)
  case "$_cm_started" in
    ''|*[!0-9]*) ;;
    *)
      if ! { [ -f "$FAKE_STATE_DIR/killed" ] && grep -qx -- "$_cm_started" "$FAKE_STATE_DIR/killed"; }; then
        printf '%s\\n' "$_cm_started"
      fi
      ;;
  esac
fi
exit 0
`;

const FAKE_TOOL = (name: string): string => `#!/bin/bash
printf '${name} %s\\n' "$*" >> "$FAKE_LOG"
exit 0
`;

const FAKE_NPM = `#!/bin/bash
if [ -n "\${FAKE_NPM_ENV_LOG:-}" ]; then
  printf 'npm CM_DB_PATH=%s|CM_ROOT_DIR=%s\\n' "\${CM_DB_PATH-}" "\${CM_ROOT_DIR-}" >> "$FAKE_NPM_ENV_LOG"
fi
printf 'npm %s\\n' "$*" >> "$FAKE_LOG"
exit 0
`;

const FAKE_NOHUP = `#!/bin/bash
printf 'nohup %s\\n' "$*" >> "$FAKE_LOG"
exec "$@"
`;

const FAKE_CURL = `#!/bin/bash
printf 'curl %s\\n' "$*" >> "$FAKE_LOG"
printf '%s' "\${FAKE_CURL_CODE:-200}"
exit 0
`;

const FAKE_PS = `#!/bin/bash
case " $* " in
  # Issue #4919: and so is when it began.
  *"lstart="*) PATH=/usr/bin:/bin exec ps "$@" ;;
esac
_cm_pid=""
_cm_prev=""
for _cm_arg in "$@"; do
  if [ "$_cm_prev" = "-p" ]; then
    _cm_pid="$_cm_arg"
  fi
  _cm_prev="$_cm_arg"
done
if [ -n "\${FAKE_PS_ALIVE_PIDS:-}" ] && [ -n "$_cm_pid" ]; then
  case " \${FAKE_PS_ALIVE_PIDS} " in
    *" $_cm_pid "*) ;;
    *) exit 1 ;;
  esac
fi
printf '%s\\n' 'node dist/server/server.js'
exit 0
`;

const FAKE_SLEEP = `#!/bin/bash
printf 'sleep %s\\n' "$*" >> "$FAKE_LOG"
if [ -n "\${FAKE_SLEEP_HOOK:-}" ]; then
  "$FAKE_SLEEP_HOOK"
fi
exit 0
`;

const FAKE_PM2 = `#!/bin/bash
printf 'pm2 %s\\n' "$*" >> "$FAKE_LOG"
case "$1" in
  list)
    if [ -n "\${FAKE_PM2_LIST:-}" ]; then
      printf '%s\\n' "$FAKE_PM2_LIST"
    fi
    ;;
  status)
    printf '%s\\n' "\${FAKE_PM2_STATUS:-commandmate online}"
    ;;
esac
exit 0
`;

const FAKE_DF = `#!/bin/bash
printf '%s\\n' 'Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on'
printf '%s\\n' '/dev/disk1 100000 40000 60000 40% 0 0 0% /'
exit 0
`;

const FAKE_DU = `#!/bin/bash
printf '%s\\n' '4.0K'
exit 0
`;

const FAKE_FREE = `#!/bin/bash
printf '%s\\n' '              total        used        free'
printf '%s\\n' 'Mem:          1000         400         600'
exit 0
`;

function writeExecutable(file: string, content: string): void {
  fs.writeFileSync(file, content.endsWith('\n') ? content : `${content}\n`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

// =============================================================================
// Sandbox
// =============================================================================

const SCRIPT_COPIES = [
  'load-env.sh',
  'stop.sh',
  'stop-server.sh',
  'start.sh',
  'build-and-start.sh',
  'restart-nobuild.sh',
  'status.sh',
  'health-check.sh',
  'restart.sh',
  'setup.sh',
  'preflight-check.sh',
] as const;

interface Sandbox {
  root: string;
  project: string;
  other: string;
  bin: string;
  binWithPm2: string;
  stateDir: string;
  log: string;
  bashEnv: string;
  home: string;
  tmp: string;
  envPort: number;
  otherPort: number;
  serverPid: number;
  otherServerPid: number;
}

/** Two distinct OS-assigned loopback ports, bound together then released. */
function allocateFreePorts(home: string, tmp: string): [number, number] {
  const probe = [
    "const net = require('net');",
    'const servers = [net.createServer(), net.createServer()];',
    'const ports = [];',
    'let ready = 0;',
    'servers.forEach((server, i) => {',
    "  server.listen(0, '127.0.0.1', () => {",
    '    ports[i] = server.address().port;',
    '    ready += 1;',
    '    if (ready === 2) {',
    '      servers[0].close(() => servers[1].close(() => process.stdout.write(ports.join(" "))));',
    '    }',
    '  });',
    '});',
  ].join('\n');
  const result = spawnSync(process.execPath, ['-e', probe], {
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
    env: { NODE_ENV: 'test', PATH: MINIMAL_PATH, HOME: home, TMPDIR: tmp },
  });
  assertSubprocessCompleted(result, 'allocate free ports');
  const ports = result.stdout
    .trim()
    .split(/\s+/)
    .map((value) => Number(value));
  expect(ports).toHaveLength(2);
  const [first, second] = ports;
  for (const port of [first, second]) {
    expect(Number.isInteger(port) && port > 0 && port < 65536).toBe(true);
    expect([3000, 60301]).not.toContain(port);
  }
  expect(first).not.toBe(second);
  return [first, second];
}

/**
 * A real child process of this test whose PID the fake lsof/kill talk about.
 * It exits on its own after 60s; afterEach kills only these own children.
 */
function spawnIdleChild(sandbox: { home: string; tmp: string; project: string }): ChildProcess {
  const child = spawn('/bin/sleep', ['60'], {
    cwd: sandbox.project, // Issue #4919: a stop script stops only its own checkout's
    stdio: 'ignore',
    env: { NODE_ENV: 'test', PATH: MINIMAL_PATH, HOME: sandbox.home, TMPDIR: sandbox.tmp },
  });
  if (child.pid === undefined) throw new Error('idle child did not get a PID');
  spawnedChildren.push(child);
  return child;
}

function createSandbox(options: { withPidFile?: boolean; projectName?: string } = {}): Sandbox {
  const root = fs.realpathSync(makeTempDir('cm-4916-'));
  const project = path.join(root, options.projectName ?? 'project');
  const other = path.join(root, 'other');
  const bin = path.join(root, 'bin');
  const binWithPm2 = path.join(root, 'bin-pm2');
  const stateDir = path.join(root, 'state');
  const log = path.join(root, 'calls.log');
  const bashEnv = path.join(root, 'bash-env.sh');
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');

  for (const dir of [project, other, bin, binWithPm2, stateDir, home, tmp]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const [envPort, otherPort] = allocateFreePorts(home, tmp);
  const serverChild = spawnIdleChild({ home, tmp, project });
  const otherServerChild = spawnIdleChild({ home, tmp, project });
  const serverPid = serverChild.pid;
  const otherServerPid = otherServerChild.pid;
  if (serverPid === undefined || otherServerPid === undefined) {
    throw new Error('idle child did not get a PID');
  }

  writeExecutable(path.join(bin, 'kill'), FAKE_KILL);
  writeExecutable(path.join(bin, 'lsof'), FAKE_LSOF);
  writeExecutable(path.join(bin, 'ss'), FAKE_TOOL('ss'));
  writeExecutable(path.join(bin, 'fuser'), FAKE_TOOL('fuser'));
  writeExecutable(path.join(bin, 'npm'), FAKE_NPM);
  writeExecutable(path.join(bin, 'nohup'), FAKE_NOHUP);
  writeExecutable(path.join(bin, 'curl'), FAKE_CURL);
  writeExecutable(path.join(bin, 'sleep'), FAKE_SLEEP);
  writeExecutable(path.join(bin, 'ps'), FAKE_PS);
  writeExecutable(path.join(bin, 'df'), FAKE_DF);
  writeExecutable(path.join(bin, 'du'), FAKE_DU);
  writeExecutable(path.join(bin, 'free'), FAKE_FREE);
  writeExecutable(path.join(binWithPm2, 'pm2'), FAKE_PM2);

  fs.mkdirSync(path.join(project, 'scripts', 'lib'), { recursive: true });
  for (const name of SCRIPT_COPIES) {
    const src = path.join(REPO_ROOT, 'scripts', name);
    const dst = path.join(project, 'scripts', name);
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, 0o755);
  }
  const portPidsSrc = path.join(REPO_ROOT, 'scripts/lib/port-pids.sh');
  const portPidsDst = path.join(project, 'scripts/lib/port-pids.sh');
  fs.copyFileSync(portPidsSrc, portPidsDst);
  fs.chmodSync(portPidsDst, 0o755);
  // Issue #5054: this box is for the stop scripts; the check of open tasks is a stand-in, seen to by the 5054 tests.
  writeExecutable(path.join(project, 'scripts/check-open-tasks.sh'), '#!/bin/bash\nexit 0\n');
  // Issue #4919: the stop scripts ask node whose process it is.
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts/lib/live-checkout.cjs'), path.join(project, 'scripts/lib/live-checkout.cjs'));
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));

  fs.mkdirSync(path.join(project, 'dist', 'server'), { recursive: true });
  fs.writeFileSync(path.join(project, 'dist/server/server.js'), '// stub\n');
  fs.mkdirSync(path.join(project, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(project, 'logs/server.log'), PID_LOG_MARKER, { mode: 0o600 });
  if (options.withPidFile) {
    fs.writeFileSync(path.join(project, 'logs/server.pid'), `${serverPid}\n`, { mode: 0o600 });
  }
  fs.writeFileSync(bashEnv, BASH_ENV_KILL);
  fs.writeFileSync(log, '');

  return {
    root,
    project,
    other,
    bin,
    binWithPm2,
    stateDir,
    log,
    bashEnv,
    home,
    tmp,
    envPort,
    otherPort,
    serverPid,
    otherServerPid,
  };
}

function writeEnv(sandbox: Sandbox, content: string | null): void {
  const envPath = path.join(sandbox.project, '.env');
  if (content === null) {
    fs.rmSync(envPath, { force: true });
  } else {
    fs.writeFileSync(envPath, content);
  }
}

function baseEnv(sandbox: Sandbox, options: { pm2?: boolean; extra?: EnvOverrides } = {}): NodeJS.ProcessEnv {
  const binPath = options.pm2
    ? `${sandbox.binWithPm2}:${sandbox.bin}:${MINIMAL_PATH}`
    : `${sandbox.bin}:${MINIMAL_PATH}`;
  const env: NodeJS.ProcessEnv = {
    PATH: binPath,
    HOME: sandbox.home,
    TMPDIR: sandbox.tmp,
    BASH_ENV: sandbox.bashEnv,
    NODE_ENV: 'test',
    LC_ALL: 'C',
    LANG: 'C',
    FAKE_LOG: sandbox.log,
    FAKE_STATE_DIR: sandbox.stateDir,
    FAKE_KILL_ALIVE_PIDS: `${sandbox.serverPid} ${sandbox.otherServerPid}`,
    FAKE_KILL_DEFAULT_ALIVE: '1',
    FAKE_LSOF_PORT: String(sandbox.envPort),
    FAKE_LSOF_PIDS: '',
    FAKE_LSOF_MAP: '',
    FAKE_CURL_CODE: '200',
  };
  for (const [key, value] of Object.entries(options.extra ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

interface RunResult {
  result: SpawnSyncReturns<string>;
  command: string;
}

interface RunOptions {
  args?: string[];
  pm2?: boolean;
  cwd?: string;
  absolute?: boolean;
  extraEnv?: EnvOverrides;
}

function runScript(sandbox: Sandbox, scriptRel: string, options: RunOptions = {}): RunResult {
  const scriptArg = options.absolute ? path.join(sandbox.project, scriptRel) : scriptRel;
  const args = options.args ?? [];
  const result = spawnSync('/bin/bash', [scriptArg, ...args], {
    cwd: options.cwd ?? sandbox.project,
    env: baseEnv(sandbox, { pm2: options.pm2, extra: options.extraEnv }),
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, `bash ${scriptArg} ${args.join(' ')}`);
  return { result, command: [scriptArg, ...args].join(' ') };
}

function runShell(sandbox: Sandbox, script: string, options: RunOptions = {}): RunResult {
  const result = spawnSync('/bin/bash', ['-c', script], {
    cwd: options.cwd ?? sandbox.project,
    env: baseEnv(sandbox, { pm2: options.pm2, extra: options.extraEnv }),
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, `bash -c ${script}`);
  return { result, command: script };
}

function readCalls(sandbox: Sandbox): string[] {
  return fs.readFileSync(sandbox.log, 'utf8').split('\n').filter((line) => line !== '');
}

async function waitForLogLine(sandbox: Sandbox, line: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (readCalls(sandbox).includes(line)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`call log never contained "${line}": ${JSON.stringify(readCalls(sandbox))}`);
}

interface FileSnapshot {
  exists: boolean;
  content: string | null;
  mode: number | null;
}

function snapshotFile(file: string): FileSnapshot {
  if (!fs.existsSync(file)) return { exists: false, content: null, mode: null };
  const stat = fs.statSync(file);
  return { exists: true, content: fs.readFileSync(file, 'utf8'), mode: stat.mode };
}

function workspaceSnapshot(sandbox: Sandbox): { pid: FileSnapshot; log: FileSnapshot } {
  return {
    pid: snapshotFile(path.join(sandbox.project, 'logs/server.pid')),
    log: snapshotFile(path.join(sandbox.project, 'logs/server.log')),
  };
}

const ROTATE_LOG_BYTES = 11 * 1024 * 1024;

function writeRotatingLogs(sandbox: Sandbox): void {
  const logFile = path.join(sandbox.project, 'logs/server.log');
  const fd = fs.openSync(logFile, 'w');
  fs.writeSync(fd, 'BIG_LOG_HEAD\n');
  fs.ftruncateSync(fd, ROTATE_LOG_BYTES);
  fs.closeSync(fd);
  fs.chmodSync(logFile, 0o600);
  fs.writeFileSync(path.join(sandbox.project, 'logs/server.log.1'), 'GEN1_SENTINEL\n', { mode: 0o600 });
}

function logFileDigest(file: string): { exists: boolean; size?: number; mode?: number; sha256?: string } {
  if (!fs.existsSync(file)) return { exists: false };
  const data = fs.readFileSync(file);
  return {
    exists: true,
    size: data.length,
    mode: fs.statSync(file).mode,
    sha256: createHash('sha256').update(data).digest('hex'),
  };
}

function rotationSnapshot(sandbox: Sandbox): {
  entries: string[];
  log: ReturnType<typeof logFileDigest>;
  gen1: ReturnType<typeof logFileDigest>;
} {
  const logs = path.join(sandbox.project, 'logs');
  return {
    entries: fs.readdirSync(logs).sort(),
    log: logFileDigest(path.join(logs, 'server.log')),
    gen1: logFileDigest(path.join(logs, 'server.log.1')),
  };
}

function nodePathResolved(projectDir: string, value: string): string {
  const resolved = path.resolve(projectDir, value);
  let prefix = resolved;
  const tail: string[] = [];
  while (prefix !== path.dirname(prefix) && !fs.existsSync(prefix)) {
    tail.unshift(path.basename(prefix));
    prefix = path.dirname(prefix);
  }
  const real = fs.realpathSync(prefix);
  return tail.length > 0 ? path.join(real, ...tail) : real;
}

function prepareNodePathSandbox(): Sandbox {
  const sandbox = createSandbox();
  fs.mkdirSync(path.join(sandbox.project, 'work'), { recursive: true });
  fs.mkdirSync(path.join(sandbox.project, 'work # backup'), { recursive: true });
  fs.mkdirSync(path.join(sandbox.project, 'exists'), { recursive: true });
  fs.mkdirSync(path.join(sandbox.project, 'x'), { recursive: true });
  fs.mkdirSync(path.join(sandbox.project, '".', 'x"'), { recursive: true });
  const neighbor = path.join(sandbox.root, 'neighbor');
  fs.mkdirSync(path.join(neighbor, 'nested', 'work'), { recursive: true });
  fs.mkdirSync(path.join(neighbor, 'work'), { recursive: true });
  fs.symlinkSync('../neighbor/nested', path.join(sandbox.project, 'link'), 'dir');
  return sandbox;
}

async function compareNodePathRow(
  sandbox: Sandbox,
  key: 'CM_DB_PATH' | 'CM_ROOT_DIR',
  inheritedValue: string,
  dotenvValue: string,
  expectedSame: boolean,
): Promise<void> {
  const sameByNode =
    nodePathResolved(sandbox.project, inheritedValue) ===
    nodePathResolved(sandbox.project, dotenvValue);
  expect(sameByNode, `Node path.resolve agreement for ${key}`).toBe(expectedSame);
  const otherKey = key === 'CM_DB_PATH' ? 'CM_ROOT_DIR' : 'CM_DB_PATH';
  const otherValue = otherKey === 'CM_ROOT_DIR' ? './repos' : './data/test.db';
  writeEnv(
    sandbox,
    [
      `CM_PORT=${sandbox.envPort}`,
      `${key}=${dotenvValue}`,
      `${otherKey}=${otherValue}`,
      `CM_AUTH_TOKEN_HASH=${SECRET}`,
      '',
    ].join('\n'),
  );
  const spec = STOP_SIDE_SPECS[0];
  const run = runScript(sandbox, spec.script, {
    extraEnv: {
      [key]: inheritedValue,
      ...successExtras(sandbox, sandbox.envPort, expectedSame),
    },
  });
  if (expectedSame) {
    await assertSuccess(sandbox, spec, run, { expectedStderr: '', port: sandbox.envPort });
  } else {
    assertFailure(sandbox, run, [key], { forbidden: [SECRET] });
  }
}

function prepareSymlinkedScriptsSandbox(): { sandbox: Sandbox; elsewhereDir: string } {
  const sandbox = createSandbox();
  const elsewhereDir = path.join(sandbox.root, 'elsewhere');
  fs.mkdirSync(elsewhereDir, { recursive: true });
  const elsewhereScripts = path.join(elsewhereDir, 'scripts');
  fs.renameSync(path.join(sandbox.project, 'scripts'), elsewhereScripts);
  fs.symlinkSync(elsewhereScripts, path.join(sandbox.project, 'scripts'), 'dir');
  return { sandbox, elsewhereDir };
}

// =============================================================================
// Expected wording
// =============================================================================

function envPathOf(sandbox: Sandbox): string {
  return path.join(sandbox.project, '.env');
}

function shellQuoteWord(word: string): string {
  if (word === '') return "''";
  return word.replace(/([^A-Za-z0-9_@%+=:,./-])/g, '\\$1');
}

function quotedCommand(words: readonly string[]): string {
  return words.map(shellQuoteWord).join(' ');
}

function unsafeFixedEnvHintLines(content: string): string[] {
  return content
    .split('\n')
    .filter((line) => /\benv\b[^\n]*\s-u\s+CM_/.test(line));
}

function forbiddenHintFindings(
  text: string,
  projectDir: string,
  scriptNames: readonly string[],
  args: readonly string[],
  portValues: readonly number[],
): string[] {
  const scrubbed = text.split(projectDir).join('<PROJECT>');
  const findings: string[] = [];
  if (/\bstatus\.sh\b/.test(scrubbed)) findings.push('status.sh');
  if (/\bPID\b/.test(scrubbed)) findings.push('PID');
  if (/\bPM2\b/.test(scrubbed) || /\bpm2\b/.test(scrubbed)) findings.push('PM2');
  for (const port of portValues) {
    if (new RegExp(`(^|[^0-9])${String(port)}([^0-9]|$)`).test(scrubbed)) findings.push(`port:${port}`);
  }
  for (const name of scriptNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^A-Za-z0-9_.-])${escaped}([^A-Za-z0-9_.-]|$)`).test(scrubbed)) {
      findings.push(`script:${name}`);
    }
  }
  for (const token of args) {
    if (token !== '' && scrubbed.includes(token)) findings.push(`token:${token}`);
  }
  return findings;
}

function expectedErrorStderr(projectDir: string, keys: readonly string[]): string {
  const envPath = path.join(projectDir, '.env');
  const errorLines = keys.map(
    (key) =>
      `ERROR: ${key} in the environment differs from .env (${envPath}); refusing to continue with an inherited value.`,
  );
  return [
    ...errorLines,
    `HINT: Unset ${keys.join(' ')} and run your command again in the same shell invocation: a separate invocation may inherit the value(s) again. (Also unset CM_PORT and MCBD_PORT unless you set them yourself for this run.)`,
    `HINT: Or make the value(s) in ${envPath} match the environment.`,
  ].join('\n') + '\n';
}

function extractIssue4916Section(content: string): string {
  const lines = content.split('\n');
  const index = lines.findIndex((line) => line.includes('Issue #4916'));
  if (index === -1) return '';
  if (lines[index].startsWith('#')) {
    const level = (lines[index].match(/^#+/) as RegExpMatchArray)[0].length;
    const out: string[] = [lines[index]];
    for (let i = index + 1; i < lines.length; i += 1) {
      const heading = /^(#+)\s/.exec(lines[i]);
      if (heading && heading[1].length <= level) break;
      out.push(lines[i]);
    }
    return out.join('\n');
  }
  const out: string[] = [lines[index]];
  for (let i = index + 1; i < lines.length && lines[i].trim() !== ''; i += 1) {
    if (lines[i].startsWith('#')) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

function auditIssue4916Section(section: string): string[] {
  if (section.trim() === '') return ['missing section'];
  const findings: string[] = [];
  for (const token of ['CM_DB_PATH', 'CM_ROOT_DIR', '.env']) {
    if (!section.includes(token)) findings.push(`missing:${token}`);
  }
  if (!/(unset|外す|外して)/i.test(section)) findings.push('missing:unset');
  if (/\bPID\b/.test(section)) findings.push('PID');
  if (/server\.pid/.test(section)) findings.push('server.pid');
  const sentences = section.split(/(?<=[。])|(?<=\.)(?=\s)/);
  for (const sentence of sentences) {
    if (!sentence.includes('status.sh')) continue;
    const scrubbed = sentence.replace(/health-check\.sh/g, '').replace(/status\.sh/g, '');
    const explains = /警告だけ|読むだけ/.test(sentence) || /only warn|read-only/i.test(sentence);
    const forbidden =
      /確かめ|確認|相手|流し直|\bcheck\w*|\bverif\w*|\btarget\w*|which server|\brerun\w*/i.test(
        scrubbed,
      );
    if (explains && !forbidden) continue;
    findings.push('status.sh');
  }
  return findings;
}

function auditIssue4916Document(content: string): string[] {
  return auditIssue4916Section(extractIssue4916Section(content));
}

function expectedPortWarning(envPath: string, port: number): string {
  return `WARNING: CM_PORT in the environment differs from .env (${envPath}); using port ${port}.\n`;
}

const NON_NUMERIC_PORT_WARNING = (envPath: string): string =>
  `WARNING: CM_PORT in the environment differs from .env (${envPath}); the environment value is not a port number.\n`;

const READ_ONLY_WARNING = 'WARNING: inherited CM_DB_PATH or CM_ROOT_DIR differs from .env; continuing because this script is read-only.\n';

function targetLine(sandbox: Sandbox): string {
  return `Stopping ${sandbox.serverPid} (node dist/server/server.js)`;
}

type ScriptId =
  | 'stop.sh'
  | 'stop-server.sh'
  | 'start.sh foreground'
  | 'start.sh --daemon'
  | 'build-and-start.sh foreground'
  | 'build-and-start.sh --daemon'
  | 'restart-nobuild.sh';

interface ScriptSpec {
  id: ScriptId;
  script: string;
  args: string[];
  daemon: boolean;
  expectPidFile: boolean;
}

const STOP_SIDE_SPECS: readonly ScriptSpec[] = [
  { id: 'stop.sh', script: 'scripts/stop.sh', args: [], daemon: false, expectPidFile: false },
  { id: 'stop-server.sh', script: 'scripts/stop-server.sh', args: [], daemon: false, expectPidFile: false },
  { id: 'start.sh foreground', script: 'scripts/start.sh', args: [], daemon: false, expectPidFile: false },
  { id: 'start.sh --daemon', script: 'scripts/start.sh', args: ['--daemon'], daemon: true, expectPidFile: true },
  {
    id: 'build-and-start.sh foreground',
    script: 'scripts/build-and-start.sh',
    args: [],
    daemon: false,
    expectPidFile: false,
  },
  {
    id: 'build-and-start.sh --daemon',
    script: 'scripts/build-and-start.sh',
    args: ['--daemon'],
    daemon: true,
    expectPidFile: true,
  },
  {
    id: 'restart-nobuild.sh',
    script: 'scripts/restart-nobuild.sh',
    args: [],
    daemon: true,
    expectPidFile: true,
  },
];

const FAILURE_STDOUT: Partial<Record<ScriptId, string>> = {
  'restart-nobuild.sh': '=== Restarting CommandMate (no build) ===\n',
};

function lsofLine(port: number): string {
  return `lsof -nP -iTCP:${port} -sTCP:LISTEN -t +w`;
}

/** Issue #4919: one look at whose process it is. Linux reads /proc, without a program. */
function ownerLook(pid: number): string[] {
  return process.platform === 'linux' ? [] : [`lsof -w -a -d cwd -p ${pid} -Fpn`];
}

/** The calls of a stop: who listens, whose it is (deciding, and right before the signal), the stop, the last look. */
function expectedStopCalls(pid: number, lsof: string): string[] {
  return [lsof, ...ownerLook(pid), ...ownerLook(pid), `kill ${pid}`, `kill -0 ${pid}`, lsof];
}

function expectedSuccessCalls(spec: ScriptSpec, sandbox: Sandbox, port: number, startedPid?: number): string[] {
  const lsof = lsofLine(port);
  const tail = (pid: number): string[] => [
    'nohup npm start',
    'npm start',
    'sleep 1',
    `kill -0 ${pid}`,
    lsof,
    'sleep 3',
    `kill -0 ${pid}`,
  ];
  switch (spec.id) {
    case 'stop.sh':
    case 'stop-server.sh':
      return expectedStopCalls(sandbox.serverPid, lsof);
    case 'start.sh foreground':
      return ['npm start'];
    case 'start.sh --daemon':
      return [lsof, ...tail(startedPidSet(startedPid))];
    case 'build-and-start.sh foreground':
      return ['npm run db:init', 'npm run build:all', 'npm start'];
    case 'build-and-start.sh --daemon':
      return ['npm run db:init', lsof, 'npm run build:all', ...tail(startedPidSet(startedPid))];
    case 'restart-nobuild.sh':
      return [
        ...expectedStopCalls(sandbox.serverPid, lsof),
        'sleep 1',
        lsof,
        ...tail(startedPidSet(startedPid)),
      ];
  }
}

function startedPidSet(pid: number | undefined): number {
  if (pid === undefined) throw new Error('started PID was not provided');
  return pid;
}

function expectedSuccessStdout(
  spec: ScriptSpec,
  sandbox: Sandbox,
  port: number,
  startedPid?: number,
  rotationMb?: number,
): string {
  const logFile = path.join(sandbox.project, 'logs/server.log');
  const pidFile = path.join(sandbox.project, 'logs/server.pid');
  const rotationPrefix =
    rotationMb === undefined
      ? ''
      : `=== Rotating log file (${rotationMb}MB > 10MB) ===\nLog rotated: ${logFile} -> ${logFile}.1\n`;
  switch (spec.id) {
    case 'stop.sh':
      return `Stopping CommandMate...\nStopping process(es) listening on port ${port}:\n${targetLine(sandbox)}\n✓ Application stopped\n`;
    case 'stop-server.sh':
      return `=== Stopping server ===\nStopping process(es) listening on port ${port}:\n${targetLine(sandbox)}\n✓ Server stopped successfully\n`;
    case 'start.sh foreground':
      return [
        'Starting CommandMate...',
        'PM2 not found, starting directly...',
        'Note: Application will run in foreground. Press Ctrl+C to stop.',
        '      Use --daemon to start in the background instead (no build).',
        '',
        '',
      ].join('\n');
    case 'start.sh --daemon':
      return (
        [
          'Starting CommandMate...',
          '=== Starting in daemon mode (no build) ===',
          '',
        ].join('\n') +
        rotationPrefix +
        [
          `✓ Server started successfully (PID: ${startedPidSet(startedPid)})`,
          `  Port:     ${port}`,
          `  Log file: ${logFile}`,
          `  PID file: ${pidFile}`,
          '',
          `To view logs:  tail -f ${logFile}`,
          `To stop:       CM_PORT=${port} ./scripts/stop-server.sh`,
          '',
        ].join('\n')
      );
    case 'build-and-start.sh foreground':
      return (
        rotationPrefix +
        [
          '=== Initializing database ===',
          '',
          '=== Building application ===',
          '',
          '=== Starting production server ===',
          '',
        ].join('\n')
      );
    case 'build-and-start.sh --daemon':
      return (
        rotationPrefix +
        [
          '=== Initializing database ===',
          '',
          '=== Starting in daemon mode ===',
          '=== Building application ===',
          '',
          '=== Starting production server in background ===',
          `✓ Server started successfully (PID: ${startedPidSet(startedPid)})`,
          `  Log file: ${logFile}`,
          `  PID file: ${pidFile}`,
          '',
          `To view logs:  tail -f ${logFile}`,
          `To stop:       CM_PORT=${port} ./scripts/stop-server.sh`,
          '',
        ].join('\n')
      );
    case 'restart-nobuild.sh':
      return (
        '=== Restarting CommandMate (no build) ===\n' +
        expectedSuccessStdout(
          STOP_SIDE_SPECS.find((s) => s.id === 'stop-server.sh') as ScriptSpec,
          sandbox,
          port,
        ) +
        expectedSuccessStdout(
          STOP_SIDE_SPECS.find((s) => s.id === 'start.sh --daemon') as ScriptSpec,
          sandbox,
          port,
          startedPid,
        )
      );
  }
}

// =============================================================================
// Shared assertions
// =============================================================================

function assertFailure(
  sandbox: Sandbox,
  run: RunResult,
  keys: readonly string[],
  options: {
    stdout?: string;
    forbidden?: string[];
  } = {},
): void {
  expect(run.result.status, run.result.stderr).not.toBe(0);
  expect(run.result.stdout).toBe(options.stdout ?? '');
  expect(run.result.stderr).toBe(expectedErrorStderr(sandbox.project, keys));
  expect(readCalls(sandbox)).toEqual([]);
  for (const value of options.forbidden ?? []) {
    expect(run.result.stdout).not.toContain(value);
    expect(run.result.stderr).not.toContain(value);
  }
}

const ASYNC_BACKGROUND_CALLS = new Set(['nohup npm start', 'npm start']);

function expectCallsInEmittedOrder(spec: ScriptSpec, calls: readonly string[], expected: readonly string[]): void {
  if (!spec.daemon) {
    expect(calls).toEqual(expected);
    return;
  }
  // Only the two lines written by the background `nohup npm start` process are
  // genuinely asynchronous against the parent's sleep/kill -0 lines; compare
  // their relative order separately and every other call in exact emitted order.
  const actualSync = calls.filter((line) => !ASYNC_BACKGROUND_CALLS.has(line));
  const expectedSync = expected.filter((line) => !ASYNC_BACKGROUND_CALLS.has(line));
  expect(actualSync).toEqual(expectedSync);
  const actualAsync = calls.filter((line) => ASYNC_BACKGROUND_CALLS.has(line));
  expect(actualAsync).toEqual(['nohup npm start', 'npm start']);
}

async function assertSuccess(
  sandbox: Sandbox,
  spec: ScriptSpec,
  run: RunResult,
  options: {
    expectedStderr: string;
    port: number;
    snapshot?: { pid: FileSnapshot; log: FileSnapshot };
    rotationMb?: number;
  },
): Promise<void> {
  expect(run.result.status, run.result.stderr).toBe(0);
  expect(run.result.stderr).toBe(options.expectedStderr);
  if (spec.daemon) await waitForLogLine(sandbox, 'npm start');

  const pidFile = path.join(sandbox.project, 'logs/server.pid');
  let startedPid: number | undefined;
  if (spec.expectPidFile) {
    expect(fs.existsSync(pidFile)).toBe(true);
    startedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(startedPid) && startedPid > 0).toBe(true);
  } else {
    expect(fs.existsSync(pidFile)).toBe(false);
  }

  expect(run.result.stdout).toBe(
    expectedSuccessStdout(spec, sandbox, options.port, startedPid, options.rotationMb),
  );
  expectCallsInEmittedOrder(
    spec,
    readCalls(sandbox),
    expectedSuccessCalls(spec, sandbox, options.port, startedPid),
  );
  expect(run.result.stdout).not.toContain(SECRET);
  expect(run.result.stderr).not.toContain(SECRET);
  if (options.snapshot) {
    expect(workspaceSnapshot(sandbox)).toEqual(options.snapshot);
  }
}

// =============================================================================
// Fixture .env values
// =============================================================================

function failureEnv(sandbox: Sandbox, options: { omitPort?: boolean } = {}): string {
  const lines = ['CM_DB_PATH=/dotenv/db.sqlite', 'CM_ROOT_DIR=/dotenv/root'];
  if (!options.omitPort) lines.push(`CM_PORT=${sandbox.envPort}`);
  lines.push(`CM_AUTH_TOKEN_HASH=${SECRET}`, '');
  return lines.join('\n');
}

function successEnv(sandbox: Sandbox, port = sandbox.envPort): string {
  return [
    `CM_DB_PATH=${sandbox.project}/data/test.db`,
    `CM_ROOT_DIR=${sandbox.project}/repos`,
    `CM_PORT=${port}`,
    `CM_AUTH_TOKEN_HASH=${SECRET}`,
    '',
  ].join('\n');
}

function successExtras(sandbox: Sandbox, port: number, needsListener: boolean): EnvOverrides {
  return {
    FAKE_LSOF_PORT: String(port),
    FAKE_LSOF_PIDS: needsListener ? String(sandbox.serverPid) : '',
  };
}

function needsListener(spec: ScriptSpec): boolean {
  return spec.id === 'stop.sh' || spec.id === 'stop-server.sh' || spec.id === 'restart-nobuild.sh';
}

// =============================================================================
// I7: every script that sources load-env.sh is accounted for, from code
// =============================================================================

interface LoadEnvConsumer {
  file: string;
  line: number;
  guard: 'exit' | 'warning' | 'none';
}

function listShellFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listShellFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.sh')) files.push(full);
  }
  return files.sort();
}

export function auditLoadEnvConsumers(scriptsRoot: string): {
  consumers: LoadEnvConsumer[];
  violations: string[];
} {
  const consumers: LoadEnvConsumer[] = [];
  const violations: string[] = [];
  for (const full of listShellFiles(scriptsRoot)) {
    const relative = path.relative(scriptsRoot, full).split(path.sep).join('/');
    const rawLines = fs.readFileSync(full, 'utf8').split('\n');
    const logicalLines: Array<{ line: number; text: string }> = [];
    let buffer = '';
    let bufferStart = 1;
    rawLines.forEach((raw, index) => {
      if (buffer === '') bufferStart = index + 1;
      if (raw.endsWith('\\')) {
        buffer += raw.slice(0, -1);
        return;
      }
      logicalLines.push({ line: bufferStart, text: buffer + raw });
      buffer = '';
    });
    if (buffer !== '') logicalLines.push({ line: bufferStart, text: buffer });
    logicalLines.forEach(({ line, text }) => {
      const trimmed = text.trim();
      if (trimmed === '' || trimmed.startsWith('#')) return;
      for (const guard of sourceGuardsOnLine(text)) {
        consumers.push({ file: relative, line, guard });
        if (guard === 'none') {
          violations.push(`${relative}:${line} sources load-env.sh without a guard`);
        } else if (guard === 'warning' && relative !== 'status.sh' && relative !== 'health-check.sh') {
          violations.push(`${relative}:${line} uses a warning-only guard outside status.sh / health-check.sh`);
        } else if (guard === 'exit' && (relative === 'status.sh' || relative === 'health-check.sh')) {
          violations.push(`${relative}:${line} exits instead of warning`);
        }
      }
    });
  }
  return { consumers, violations };
}

interface ShellToken {
  value: string;
  quoted: boolean;
  operator: boolean;
}

function tokenizeShellLine(line: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let current = '';
  let started = false;
  let quoted = false;
  let quote: string | null = null;
  const flush = (): void => {
    if (!started) return;
    tokens.push({ value: current, quoted, operator: false });
    current = '';
    started = false;
    quoted = false;
  };
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        current += line[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      current += line[i + 1];
      started = true;
      i += 1;
      continue;
    }
    if (ch === '#' && !started) break;
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      quoted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === '|' && line[i + 1] === '|') {
      flush();
      tokens.push({ value: '||', quoted: false, operator: true });
      i += 1;
      continue;
    }
    if (ch === '&' && line[i + 1] === '&') {
      flush();
      tokens.push({ value: '&&', quoted: false, operator: true });
      i += 1;
      continue;
    }
    if ('|&;(){}'.includes(ch)) {
      flush();
      tokens.push({ value: ch, quoted: false, operator: true });
      continue;
    }
    if (ch === '!' && !started) {
      tokens.push({ value: '!', quoted: false, operator: true });
      continue;
    }
    current += ch;
    started = true;
  }
  flush();
  return tokens;
}

function wholeLineGuard(tokens: ShellToken[]): LoadEnvConsumer['guard'] {
  const isWord = (token: ShellToken | undefined, value: string): boolean =>
    Boolean(token && !token.operator && token.value === value);
  if (tokens.length === 5) {
    if (
      tokens[2].operator &&
      tokens[2].value === '||' &&
      isWord(tokens[3], 'exit') &&
      isWord(tokens[4], '1')
    ) {
      return 'exit';
    }
  }
  if (tokens.length === 8) {
    if (
      tokens[2].operator &&
      tokens[2].value === '||' &&
      isWord(tokens[3], 'echo') &&
      tokens[4] &&
      !tokens[4].operator &&
      tokens[4].value.startsWith('WARNING:') &&
      tokens[5] &&
      !tokens[5].operator &&
      tokens[5].value === '>' &&
      tokens[6] &&
      tokens[6].operator &&
      tokens[6].value === '&' &&
      isWord(tokens[7], '2')
    ) {
      return 'warning';
    }
  }
  return 'none';
}

function sourceGuardsOnLine(line: string): LoadEnvConsumer['guard'][] {
  const tokens = tokenizeShellLine(line);
  const indices: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.operator || token.quoted) continue;
    if (token.value !== 'source' && token.value !== '.') continue;
    const argument = tokens[i + 1];
    if (!argument || argument.operator || !argument.value.includes('load-env.sh')) continue;
    indices.push(i);
  }
  if (indices.length === 0) return [];
  if (indices.length === 1 && indices[0] === 0) {
    return [wholeLineGuard(tokens)];
  }
  return indices.map(() => 'none');
}

describe('Issue #4916 I7: every source of load-env.sh carries its guard', () => {
  it('counts the real consumers from scripts/ and pins each guard', () => {
    const audit = auditLoadEnvConsumers(path.join(REPO_ROOT, 'scripts'));
    expect(audit.violations).toEqual([]);
    expect(audit.consumers.map((c) => `${c.file}:${c.guard}`)).toEqual([
      'build-and-start.sh:exit',
      'check-open-tasks.sh:exit',
      'health-check.sh:warning',
      'start.sh:exit',
      'status.sh:warning',
      'stop-server.sh:exit',
      'stop.sh:exit',
    ]);
  });

  it('goes red for a fake directory with an unguarded source (same function)', () => {
    const dir = makeTempDir('cm-4916-audit-');
    fs.writeFileSync(
      path.join(dir, 'unguarded.sh'),
      ['#!/bin/bash', 'SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"', 'source "$SCRIPT_DIR/load-env.sh"', ''].join('\n'),
    );
    const audit = auditLoadEnvConsumers(dir);
    expect(audit.violations).toEqual(['unguarded.sh:3 sources load-env.sh without a guard']);
  });

  it('goes red for an unguarded source continued across lines (same function)', () => {
    const dir = makeTempDir('cm-4916-audit-continued-');
    fs.writeFileSync(
      path.join(dir, 'continued.sh'),
      ['#!/bin/bash', 'source \\', '  "$SCRIPT_DIR/load-env.sh"', ''].join('\n'),
    );
    const audit = auditLoadEnvConsumers(dir);
    expect(audit.violations).toEqual(['continued.sh:2 sources load-env.sh without a guard']);
  });

  it('joins a continuation inside the file name without adding whitespace (same function)', () => {
    const dir = makeTempDir('cm-4916-audit-continued-name-');
    fs.writeFileSync(
      path.join(dir, 'continued-name.sh'),
      ['#!/bin/bash', 'source "$SCRIPT_DIR/load-\\', 'env.sh"', ''].join('\n'),
    );
    const audit = auditLoadEnvConsumers(dir);
    expect(audit.violations).toEqual(['continued-name.sh:2 sources load-env.sh without a guard']);
  });

  it('goes red for source in if/while/until/!/{/(/then/do/else positions (same function)', () => {
    const dir = makeTempDir('cm-4916-audit-positions-');
    fs.writeFileSync(
      path.join(dir, 'positions.sh'),
      [
        '#!/bin/bash',
        'if source "$SCRIPT_DIR/load-env.sh"; then true; fi',
        'while source "$SCRIPT_DIR/load-env.sh"; do true; done',
        'until source "$SCRIPT_DIR/load-env.sh"; do true; done',
        '! source "$SCRIPT_DIR/load-env.sh"',
        '{ source "$SCRIPT_DIR/load-env.sh"; }',
        '( source "$SCRIPT_DIR/load-env.sh" )',
        'then source "$SCRIPT_DIR/load-env.sh"',
        'do source "$SCRIPT_DIR/load-env.sh"',
        'else source "$SCRIPT_DIR/load-env.sh"',
        '',
      ].join('\n'),
    );
    const audit = auditLoadEnvConsumers(dir);
    expect(audit.violations).toEqual([
      'positions.sh:2 sources load-env.sh without a guard',
      'positions.sh:3 sources load-env.sh without a guard',
      'positions.sh:4 sources load-env.sh without a guard',
      'positions.sh:5 sources load-env.sh without a guard',
      'positions.sh:6 sources load-env.sh without a guard',
      'positions.sh:7 sources load-env.sh without a guard',
      'positions.sh:8 sources load-env.sh without a guard',
      'positions.sh:9 sources load-env.sh without a guard',
      'positions.sh:10 sources load-env.sh without a guard',
    ]);
  });

  it('goes red for exit/warning guard shapes that do not end the line and prefixed sources (same function)', () => {
    const dir = makeTempDir('cm-4916-audit-guard-shapes-');
    fs.writeFileSync(
      path.join(dir, 'guard-shapes.sh'),
      [
        '#!/bin/bash',
        'source "$SCRIPT_DIR/load-env.sh" || exit 1 &',
        'source "$SCRIPT_DIR/load-env.sh" || exit 1 | cat',
        'source "$SCRIPT_DIR/load-env.sh" || exit 1; echo ok',
        '( source "$SCRIPT_DIR/load-env.sh" || exit 1 )',
        '{ source "$SCRIPT_DIR/load-env.sh" || exit 1; } &',
        'source "$SCRIPT_DIR/load-env.sh" || exit 1 && echo ok',
        'if source "$SCRIPT_DIR/load-env.sh" || exit 1; then true; fi',
        'source "$SCRIPT_DIR/load-env.sh" || echo "WARNING: mismatch" >&2 &',
        'source "$SCRIPT_DIR/load-env.sh" || echo "WARNING: mismatch" >&2; echo ok',
        '',
      ].join('\n'),
    );
    const audit = auditLoadEnvConsumers(dir);
    expect(audit.violations).toEqual([
      'guard-shapes.sh:2 sources load-env.sh without a guard',
      'guard-shapes.sh:3 sources load-env.sh without a guard',
      'guard-shapes.sh:4 sources load-env.sh without a guard',
      'guard-shapes.sh:5 sources load-env.sh without a guard',
      'guard-shapes.sh:6 sources load-env.sh without a guard',
      'guard-shapes.sh:7 sources load-env.sh without a guard',
      'guard-shapes.sh:8 sources load-env.sh without a guard',
      'guard-shapes.sh:9 sources load-env.sh without a guard',
      'guard-shapes.sh:10 sources load-env.sh without a guard',
    ]);
  });

  it('accepts a line-end comment after || exit 1 as the whole-line guard (same function)', () => {
    const dir = makeTempDir('cm-4916-audit-comment-guard-');
    fs.writeFileSync(
      path.join(dir, 'comment-guard.sh'),
      ['#!/bin/bash', 'source "$SCRIPT_DIR/load-env.sh" || exit 1 # keep this comment', ''].join('\n'),
    );
    const audit = auditLoadEnvConsumers(dir);
    expect(audit.violations).toEqual([]);
    expect(audit.consumers.map((c) => `${c.file}:${c.line}:${c.guard}`)).toEqual([
      'comment-guard.sh:2:exit',
    ]);
  });

  it('ignores comments and quoted strings (same function)', () => {
    const dir = makeTempDir('cm-4916-audit-strings-');
    fs.writeFileSync(
      path.join(dir, 'strings.sh'),
      [
        '#!/bin/bash',
        '# source "$SCRIPT_DIR/load-env.sh"',
        'echo "source scripts/load-env.sh"',
        "echo 'source scripts/load-env.sh'",
        'echo "source" "scripts/load-env.sh"',
        '',
      ].join('\n'),
    );
    const audit = auditLoadEnvConsumers(dir);
    expect(audit.violations).toEqual([]);
    expect(audit.consumers).toEqual([]);
  });

  it('accepts the two guarded forms in the fake directory (negative control)', () => {
    const dir = makeTempDir('cm-4916-audit-ok-');
    fs.writeFileSync(
      path.join(dir, 'stop.sh'),
      '#!/bin/bash\nsource "$SCRIPT_DIR/load-env.sh" || exit 1\n',
    );
    fs.writeFileSync(
      path.join(dir, 'status.sh'),
      '#!/bin/bash\nsource "$SCRIPT_DIR/load-env.sh" || echo "WARNING: mismatch" >&2\n',
    );
    const audit = auditLoadEnvConsumers(dir);
    expect(audit.violations).toEqual([]);
    expect(audit.consumers.map((c) => `${c.file}:${c.guard}`)).toEqual(['status.sh:warning', 'stop.sh:exit']);
  });
});

// =============================================================================
// I1/I2/I3/I4/I5/I8: stop-side scripts
// =============================================================================

describe('Issue #4916: stop-side scripts refuse inherited CM_DB_PATH / CM_ROOT_DIR mismatches', () => {
  for (const spec of STOP_SIDE_SPECS) {
    describe(spec.id, () => {
      it('fails on CM_DB_PATH mismatch before stopping or building', () => {
        const sandbox = createSandbox({ withPidFile: true });
        writeEnv(sandbox, failureEnv(sandbox));
        const before = workspaceSnapshot(sandbox);
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          extraEnv: { CM_DB_PATH: '/inherited/db.sqlite' },
        });
        expect(run.command).toBe([spec.script, ...spec.args].join(' '));
        assertFailure(sandbox, run, ['CM_DB_PATH'], {
          stdout: FAILURE_STDOUT[spec.id],
          forbidden: [SECRET, '/dotenv/db.sqlite', '/inherited/db.sqlite', '/dotenv/root'],
        });
        expect(workspaceSnapshot(sandbox)).toEqual(before);
      });

      it('fails on CM_ROOT_DIR mismatch before stopping or building', () => {
        const sandbox = createSandbox({ withPidFile: true });
        writeEnv(sandbox, failureEnv(sandbox));
        const before = workspaceSnapshot(sandbox);
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          extraEnv: { CM_ROOT_DIR: '/inherited/root' },
        });
        assertFailure(sandbox, run, ['CM_ROOT_DIR'], {
          stdout: FAILURE_STDOUT[spec.id],
          forbidden: [SECRET, '/dotenv/db.sqlite', '/inherited/root', '/dotenv/root'],
        });
        expect(workspaceSnapshot(sandbox)).toEqual(before);
      });

      it('fails on both mismatches, listing both keys', () => {
        const sandbox = createSandbox({ withPidFile: true });
        writeEnv(sandbox, failureEnv(sandbox));
        const before = workspaceSnapshot(sandbox);
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          extraEnv: { CM_DB_PATH: '/inherited/db.sqlite', CM_ROOT_DIR: '/inherited/root' },
        });
        assertFailure(sandbox, run, ['CM_DB_PATH', 'CM_ROOT_DIR'], {
          stdout: FAILURE_STDOUT[spec.id],
          forbidden: [SECRET, '/dotenv/db.sqlite', '/inherited/db.sqlite', '/inherited/root'],
        });
        expect(workspaceSnapshot(sandbox)).toEqual(before);
      });

      it('fails on CM_DB_PATH + CM_PORT mismatch with the fixed hint (I9)', () => {
        const sandbox = createSandbox({ withPidFile: true });
        writeEnv(sandbox, failureEnv(sandbox));
        const before = workspaceSnapshot(sandbox);
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          extraEnv: { CM_DB_PATH: '/inherited/db.sqlite', CM_PORT: String(sandbox.otherPort) },
        });
        assertFailure(sandbox, run, ['CM_DB_PATH'], {
          stdout: FAILURE_STDOUT[spec.id],
          forbidden: [SECRET, '/dotenv/db.sqlite', '/inherited/db.sqlite'],
        });
        expect(workspaceSnapshot(sandbox)).toEqual(before);
      });

      it('fails on CM_DB_PATH mismatch when .env has no CM_PORT and the environment sets CM_PORT', () => {
        const sandbox = createSandbox({ withPidFile: true });
        writeEnv(sandbox, failureEnv(sandbox, { omitPort: true }));
        const before = workspaceSnapshot(sandbox);
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          extraEnv: { CM_DB_PATH: '/inherited/db.sqlite', CM_PORT: String(sandbox.otherPort) },
        });
        assertFailure(sandbox, run, ['CM_DB_PATH'], {
          stdout: FAILURE_STDOUT[spec.id],
          forbidden: [SECRET, '/dotenv/db.sqlite', '/inherited/db.sqlite', '/dotenv/root'],
        });
        expect(workspaceSnapshot(sandbox)).toEqual(before);
      });

      it('fails on CM_ROOT_DIR mismatch when .env has no CM_PORT and the environment sets CM_PORT', () => {
        const sandbox = createSandbox({ withPidFile: true });
        writeEnv(sandbox, failureEnv(sandbox, { omitPort: true }));
        const before = workspaceSnapshot(sandbox);
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          extraEnv: { CM_ROOT_DIR: '/inherited/root', CM_PORT: String(sandbox.otherPort) },
        });
        assertFailure(sandbox, run, ['CM_ROOT_DIR'], {
          stdout: FAILURE_STDOUT[spec.id],
          forbidden: [SECRET, '/dotenv/db.sqlite', '/inherited/root', '/dotenv/root'],
        });
        expect(workspaceSnapshot(sandbox)).toEqual(before);
      });

      it('warns and succeeds on CM_PORT-only mismatch, using the environment port', async () => {
        const sandbox = createSandbox();
        writeEnv(sandbox, successEnv(sandbox, sandbox.envPort));
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          extraEnv: { CM_PORT: String(sandbox.otherPort), ...successExtras(sandbox, sandbox.otherPort, needsListener(spec)) },
        });
        const portWarning = expectedPortWarning(envPathOf(sandbox), sandbox.otherPort);
        await assertSuccess(sandbox, spec, run, {
          expectedStderr:
            spec.id === 'restart-nobuild.sh' ? portWarning + portWarning : portWarning,
          port: sandbox.otherPort,
        });
        const calls = readCalls(sandbox);
        if (needsListener(spec)) {
          expect(calls).toContain(lsofLine(sandbox.otherPort));
          expect(calls).toContain(`kill ${sandbox.serverPid}`);
        } else if (spec.daemon) {
          expect(calls).toContain(lsofLine(sandbox.otherPort));
        }
      });

      it('accepts a same-location spelling difference silently (run from another cwd)', async () => {
        const sandbox = createSandbox();
        const formIndex = STOP_SIDE_SPECS.findIndex((s) => s.id === spec.id);
        const same = sameLocationCase(sandbox, formIndex);
        writeEnv(sandbox, same.envContent);
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          absolute: true,
          cwd: sandbox.other,
          extraEnv: { ...same.env, ...successExtras(sandbox, sandbox.envPort, needsListener(spec)) },
        });
        await assertSuccess(sandbox, spec, run, { expectedStderr: '', port: sandbox.envPort });
      });

      it('loads values from .env when no CM_* is inherited', async () => {
        const sandbox = createSandbox();
        writeEnv(sandbox, successEnv(sandbox, sandbox.envPort));
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          extraEnv: successExtras(sandbox, sandbox.envPort, needsListener(spec)),
        });
        await assertSuccess(sandbox, spec, run, { expectedStderr: '', port: sandbox.envPort });
      });

      it('honours inherited values silently when .env is missing', async () => {
        const sandbox = createSandbox();
        writeEnv(sandbox, null);
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          extraEnv: {
            CM_DB_PATH: '/inherited/db.sqlite',
            CM_ROOT_DIR: '/inherited/root',
            CM_PORT: String(sandbox.otherPort),
            ...successExtras(sandbox, sandbox.otherPort, needsListener(spec)),
          },
        });
        await assertSuccess(sandbox, spec, run, { expectedStderr: '', port: sandbox.otherPort });
      });

      it('honours inherited values silently when .env has none of the keys', async () => {
        const sandbox = createSandbox();
        writeEnv(sandbox, `CM_AUTH_TOKEN_HASH=${SECRET}\n`);
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          extraEnv: {
            CM_DB_PATH: '/inherited/db.sqlite',
            CM_ROOT_DIR: '/inherited/root',
            CM_PORT: String(sandbox.otherPort),
            ...successExtras(sandbox, sandbox.otherPort, needsListener(spec)),
          },
        });
        await assertSuccess(sandbox, spec, run, { expectedStderr: '', port: sandbox.otherPort });
      });
    });
  }
});

// =============================================================================
// Same-location spellings (I3)
// =============================================================================

const SAME_LOCATION_NAMES = [
  'relative .env path against absolute environment path',
  '.. and trailing slash',
  '// and a double-quoted value',
  'symlinked parent directory',
  'CRLF, quotes and an inline # comment',
  'unquoted trailing whitespace and inline # comment',
  'a database file that does not exist yet',
] as const;

function sameLocationCase(sandbox: Sandbox, index: number): { envContent: string; env: EnvOverrides } {
  const { project } = sandbox;
  const cases: Array<() => { envContent: string; env: EnvOverrides }> = [
    () => ({
      envContent: [
        `CM_PORT=${sandbox.envPort}`,
        'CM_DB_PATH=./data/test.db',
        'CM_ROOT_DIR=./repos',
        `CM_AUTH_TOKEN_HASH=${SECRET}`,
        '',
      ].join('\n'),
      env: { CM_DB_PATH: `${project}/data/test.db`, CM_ROOT_DIR: `${project}/repos` },
    }),
    () => ({
      envContent: [
        `CM_PORT=${sandbox.envPort}`,
        'CM_DB_PATH=./data/../data/test.db',
        `CM_ROOT_DIR=${project}/repos/`,
        `CM_AUTH_TOKEN_HASH=${SECRET}`,
        '',
      ].join('\n'),
      env: { CM_DB_PATH: `${project}/data/test.db`, CM_ROOT_DIR: `${project}/repos` },
    }),
    () => ({
      envContent: [
        `CM_PORT=${sandbox.envPort}`,
        `CM_DB_PATH=${project}//data//test.db`,
        `CM_ROOT_DIR="${project}/repos"`,
        `CM_AUTH_TOKEN_HASH=${SECRET}`,
        '',
      ].join('\n'),
      env: { CM_DB_PATH: `${project}/data/test.db`, CM_ROOT_DIR: `${project}/repos` },
    }),
    () => {
      fs.mkdirSync(path.join(project, 'real'), { recursive: true });
      const link = path.join(project, 'link');
      if (!fs.existsSync(link)) fs.symlinkSync('real', link, 'dir');
      return {
        envContent: [
          `CM_PORT=${sandbox.envPort}`,
          `CM_DB_PATH=${project}/link/test.db`,
          `CM_ROOT_DIR=${project}/link/root`,
          `CM_AUTH_TOKEN_HASH=${SECRET}`,
          '',
        ].join('\n'),
        env: { CM_DB_PATH: `${project}/real/test.db`, CM_ROOT_DIR: `${project}/real/root` },
      };
    },
    () => ({
      envContent:
        `CM_PORT=${sandbox.envPort}\n` +
        `CM_DB_PATH="${project}/data/test.db" # note\r\n` +
        `CM_ROOT_DIR='${project}/repos'   \r\n` +
        `CM_AUTH_TOKEN_HASH=${SECRET}\n`,
      env: { CM_DB_PATH: `${project}/data/test.db`, CM_ROOT_DIR: `${project}/repos` },
    }),
    () => ({
      envContent: [
        `CM_PORT=${sandbox.envPort}`,
        `CM_DB_PATH=${project}/data/test.db   `,
        `CM_ROOT_DIR=${project}/repos # root comment`,
        `CM_AUTH_TOKEN_HASH=${SECRET}`,
        '',
      ].join('\n'),
      env: { CM_DB_PATH: `${project}/data/test.db`, CM_ROOT_DIR: `${project}/repos` },
    }),
    () => ({
      envContent: [
        `CM_PORT=${sandbox.envPort}`,
        'CM_DB_PATH=./data/missing.db',
        'CM_ROOT_DIR=./data/./missing-root',
        `CM_AUTH_TOKEN_HASH=${SECRET}`,
        '',
      ].join('\n'),
      env: { CM_DB_PATH: `${project}/data/missing.db`, CM_ROOT_DIR: `${project}/data/missing-root` },
    }),
  ];
  return cases[index % cases.length]();
}

describe('Issue #4916 I3: same-location spellings are not mismatches', () => {
  for (let index = 0; index < SAME_LOCATION_NAMES.length; index += 1) {
    it(`accepts ${SAME_LOCATION_NAMES[index]} silently`, async () => {
      const sandbox = createSandbox();
      const same = sameLocationCase(sandbox, index);
      writeEnv(sandbox, same.envContent);
      const spec = STOP_SIDE_SPECS[0];
      const run = runScript(sandbox, spec.script, {
        absolute: true,
        cwd: sandbox.other,
        extraEnv: { ...same.env, ...successExtras(sandbox, sandbox.envPort, true) },
      });
      await assertSuccess(sandbox, spec, run, { expectedStderr: '', port: sandbox.envPort });
    });
  }

  it('does not treat a value exported raw by a parent script as a mismatch', async () => {
    const sandbox = createSandbox();
    writeEnv(
      sandbox,
      [
        `CM_PORT=${sandbox.envPort}`,
        `CM_DB_PATH="${sandbox.project}/data/test.db" # note`,
        `CM_ROOT_DIR='${sandbox.project}/repos'`,
        `CM_AUTH_TOKEN_HASH=${SECRET}`,
        '',
      ].join('\n'),
    );
    const spec = STOP_SIDE_SPECS[0];
    const result = spawnSync(
      '/bin/bash',
      ['-c', '. scripts/load-env.sh || exit 1; exec /bin/bash scripts/stop.sh'],
      {
        cwd: sandbox.project,
        env: baseEnv(sandbox, {
          extra: successExtras(sandbox, sandbox.envPort, true),
        }),
        encoding: 'utf8',
        timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
      },
    );
    assertSubprocessCompleted(result, 'parent source + child stop.sh');
    const run: RunResult = { result, command: 'scripts/stop.sh' };
    await assertSuccess(sandbox, spec, run, { expectedStderr: '', port: sandbox.envPort });
  });

  it('compares an environment relative path against the project dir, not the cwd (m4)', async () => {
    const sandbox = createSandbox();
    writeEnv(
      sandbox,
      [
        `CM_PORT=${sandbox.envPort}`,
        `CM_DB_PATH=${sandbox.project}/data/test.db`,
        `CM_ROOT_DIR=${sandbox.project}/repos`,
        '',
      ].join('\n'),
    );
    const spec = STOP_SIDE_SPECS[0];
    const run = runScript(sandbox, spec.script, {
      absolute: true,
      cwd: sandbox.other,
      extraEnv: {
        CM_DB_PATH: './data/test.db',
        CM_ROOT_DIR: './repos',
        ...successExtras(sandbox, sandbox.envPort, true),
      },
    });
    await assertSuccess(sandbox, spec, run, { expectedStderr: '', port: sandbox.envPort });
  });
});

// =============================================================================
// r2: Node path.resolve order, literal inherited values, and log rotation
// =============================================================================

describe('Issue #4916 r2: path comparison follows Node path.resolve order', () => {
  for (const key of ['CM_DB_PATH', 'CM_ROOT_DIR'] as const) {
    it(`${key}: ./link/../work matches Node's project/work destination`, async () => {
      const sandbox = prepareNodePathSandbox();
      await compareNodePathRow(sandbox, key, './link/../work', './work', true);
    });

    it(`${key}: ./link/../work conflicts with the symlink destination ../neighbor/work`, async () => {
      const sandbox = prepareNodePathSandbox();
      await compareNodePathRow(sandbox, key, './link/../work', '../neighbor/work', false);
    });

    it(`${key}: .. through an existing directory collapses like Node`, async () => {
      const sandbox = prepareNodePathSandbox();
      await compareNodePathRow(sandbox, key, './exists/../work', './work', true);
    });

    it(`${key}: .. through a missing directory collapses like Node`, async () => {
      const sandbox = prepareNodePathSandbox();
      await compareNodePathRow(sandbox, key, './missing/../work', './work', true);
    });

    it(`${key}: inherited ./work # backup is literal and conflicts with .env ./work`, async () => {
      const sandbox = prepareNodePathSandbox();
      await compareNodePathRow(sandbox, key, './work # backup', './work', false);
    });

    it(`${key}: inherited "./x" keeps quote characters and conflicts with .env ./x`, async () => {
      const sandbox = prepareNodePathSandbox();
      await compareNodePathRow(sandbox, key, '"./x"', './x', false);
    });
  }

  it('resolves ../x from a symlinked PROJECT_DIR physical directory', async () => {
    const sandbox = createSandbox({ projectName: 'deep/project' });
    const alias = path.join(sandbox.root, 'alias-project');
    fs.symlinkSync(path.join('deep', 'project'), alias, 'dir');
    const expectedFromParent = nodePathResolved(sandbox.project, '../x');
    writeEnv(
      sandbox,
      [
        `CM_PORT=${sandbox.envPort}`,
        `CM_DB_PATH=${expectedFromParent}`,
        'CM_ROOT_DIR=./repos',
        `CM_AUTH_TOKEN_HASH=${SECRET}`,
        '',
      ].join('\n'),
    );
    const scriptPath = path.join(alias, 'scripts/stop.sh');
    const result = spawnSync('/bin/bash', [scriptPath], {
      cwd: sandbox.other,
      env: baseEnv(sandbox, {
        extra: {
          CM_DB_PATH: '../x',
          ...successExtras(sandbox, sandbox.envPort, true),
        },
      }),
      encoding: 'utf8',
      timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
    });
    assertSubprocessCompleted(result, 'symlinked PROJECT_DIR stop.sh');
    const run: RunResult = { result, command: quotedCommand([scriptPath]) };
    await assertSuccess(sandbox, STOP_SIDE_SPECS[0], run, {
      expectedStderr: '',
      port: sandbox.envPort,
    });
  });

  it('treats an inherited raw value byte-identical to .env raw value as the same (quotes/comment/CRLF)', async () => {
    const sandbox = createSandbox();
    const rawDb = `"${sandbox.project}/data/test.db" # note\r`;
    const rawRoot = `'${sandbox.project}/repos'   \r`;
    writeEnv(
      sandbox,
      `CM_PORT=${sandbox.envPort}\nCM_DB_PATH=${rawDb}\nCM_ROOT_DIR=${rawRoot}\nCM_AUTH_TOKEN_HASH=${SECRET}\n`,
    );
    const run = runScript(sandbox, 'scripts/stop.sh', {
      extraEnv: {
        CM_DB_PATH: rawDb,
        CM_ROOT_DIR: rawRoot,
        ...successExtras(sandbox, sandbox.envPort, true),
      },
    });
    await assertSuccess(sandbox, STOP_SIDE_SPECS[0], run, {
      expectedStderr: '',
      port: sandbox.envPort,
    });
  });
});

describe('Issue #4916 r3: .env stays in <project> when scripts is a symlink', () => {
  it('reads <project>/.env instead of the symlink target parent .env', () => {
    const { sandbox, elsewhereDir } = prepareSymlinkedScriptsSandbox();
    const projectDb = path.join(sandbox.project, 'project.db');
    const projectRoot = path.join(sandbox.project, 'repos');
    writeEnv(
      sandbox,
      [
        `CM_DB_PATH=${projectDb}`,
        `CM_ROOT_DIR=${projectRoot}`,
        `CM_PORT=${sandbox.envPort}`,
        `CM_AUTH_TOKEN_HASH=${SECRET}`,
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(elsewhereDir, '.env'),
      [
        `CM_DB_PATH=${path.join(elsewhereDir, 'other.db')}`,
        `CM_ROOT_DIR=${path.join(elsewhereDir, 'other-root')}`,
        `CM_PORT=${sandbox.otherPort}`,
        `CM_AUTH_TOKEN_HASH=${SECRET}_OTHER`,
        '',
      ].join('\n'),
    );
    const run = runShell(
      sandbox,
      'source scripts/load-env.sh; rc=$?; printf "%s\\n" "$CM_DB_PATH|$CM_ROOT_DIR|$CM_PORT"; exit $rc',
      { extraEnv: {} },
    );
    expect(run.result.status, run.result.stderr).toBe(0);
    expect(run.result.stderr).toBe('');
    expect(run.result.stdout).toBe(`${projectDb}|${projectRoot}|${sandbox.envPort}\n`);
  });

  it('names <project>/.env in the mismatch hint when scripts is a symlink', () => {
    const { sandbox, elsewhereDir } = prepareSymlinkedScriptsSandbox();
    writeEnv(sandbox, failureEnv(sandbox));
    fs.writeFileSync(
      path.join(elsewhereDir, '.env'),
      [
        `CM_DB_PATH=${path.join(elsewhereDir, 'other.db')}`,
        `CM_ROOT_DIR=${path.join(elsewhereDir, 'other-root')}`,
        `CM_PORT=${sandbox.otherPort}`,
        `CM_AUTH_TOKEN_HASH=${SECRET}_OTHER`,
        '',
      ].join('\n'),
    );
    const before = workspaceSnapshot(sandbox);
    const run = runScript(sandbox, 'scripts/stop.sh', {
      extraEnv: { CM_DB_PATH: '/inherited/db.sqlite' },
    });
    assertFailure(sandbox, run, ['CM_DB_PATH'], {
      forbidden: [SECRET, '/dotenv/db.sqlite', '/inherited/db.sqlite'],
    });
    expect(run.result.stderr).not.toContain(path.join(elsewhereDir, '.env'));
    expect(workspaceSnapshot(sandbox)).toEqual(before);
  });
});

describe('Issue #4916 r2: log rotation waits until after the mismatch check', () => {
  for (const specId of ['start.sh --daemon', 'build-and-start.sh --daemon'] as const) {
    const spec = STOP_SIDE_SPECS.find((candidate) => candidate.id === specId) as ScriptSpec;

    it(`${specId}: a mismatch leaves the oversized log and .1 untouched`, () => {
      const sandbox = createSandbox({ withPidFile: true });
      writeEnv(sandbox, failureEnv(sandbox));
      writeRotatingLogs(sandbox);
      const before = rotationSnapshot(sandbox);
      const run = runScript(sandbox, spec.script, {
        args: spec.args,
        extraEnv: { CM_DB_PATH: '/inherited/db.sqlite' },
      });
      assertFailure(sandbox, run, ['CM_DB_PATH'], {
        forbidden: [SECRET, '/dotenv/db.sqlite', '/inherited/db.sqlite'],
      });
      expect(rotationSnapshot(sandbox)).toEqual(before);
    });

    it(`${specId}: rotates the log when there is no mismatch (positive control)`, async () => {
      const sandbox = createSandbox();
      writeEnv(sandbox, successEnv(sandbox, sandbox.envPort));
      writeRotatingLogs(sandbox);
      const run = runScript(sandbox, spec.script, {
        args: spec.args,
        extraEnv: successExtras(sandbox, sandbox.envPort, false),
      });
      await assertSuccess(sandbox, spec, run, {
        expectedStderr: '',
        port: sandbox.envPort,
        rotationMb: 11,
      });
      const logs = path.join(sandbox.project, 'logs');
      expect(fs.existsSync(path.join(logs, 'server.log'))).toBe(true);
      expect(fs.statSync(path.join(logs, 'server.log')).size).toBe(0);
      expect(fs.statSync(path.join(logs, 'server.log.1')).size).toBe(ROTATE_LOG_BYTES);
      expect(fs.readFileSync(path.join(logs, 'server.log.2'), 'utf8')).toBe('GEN1_SENTINEL\n');
      expect(fs.existsSync(path.join(logs, 'server.log.3'))).toBe(false);
    });
  }
});

// =============================================================================
// I4: empty inherited value vs a value in .env
// =============================================================================

describe('Issue #4916 I4: an empty inherited value is a mismatch, not an absent key', () => {
  for (const key of ['CM_DB_PATH', 'CM_ROOT_DIR'] as const) {
    it(`fails when inherited ${key} is empty and .env has a value`, () => {
      const sandbox = createSandbox({ withPidFile: true });
      writeEnv(sandbox, failureEnv(sandbox));
      const before = workspaceSnapshot(sandbox);
      const run = runScript(sandbox, 'scripts/stop.sh', {
        extraEnv: { [key]: '' },
      });
      assertFailure(sandbox, run, [key], { forbidden: [SECRET, '/dotenv/db.sqlite', '/dotenv/root'] });
      expect(workspaceSnapshot(sandbox)).toEqual(before);
    });
  }
});

// =============================================================================
// I5: values never leak; CM_PORT warning only prints numbers
// =============================================================================

describe('Issue #4916 I5: diagnostics never print secret or path values', () => {
  it('keeps every sentinel out of stdout/stderr on a DB+ROOT+PORT mismatch', () => {
    const sandbox = createSandbox({ withPidFile: true });
    const envContent = [
      `CM_DB_PATH=/dotenv/${SECRET}_DB`,
      `CM_ROOT_DIR=/dotenv/${SECRET}_ROOT`,
      `CM_PORT=${sandbox.envPort}`,
      `CM_AUTH_TOKEN_HASH=${SECRET}_AUTH`,
      '',
    ].join('\n');
    writeEnv(sandbox, envContent);
    const before = workspaceSnapshot(sandbox);
    const run = runScript(sandbox, 'scripts/stop.sh', {
      extraEnv: {
        CM_DB_PATH: `/inherited/${SECRET}_ENV_DB`,
        CM_ROOT_DIR: `/inherited/${SECRET}_ENV_ROOT`,
        CM_PORT: String(sandbox.otherPort),
      },
    });
    assertFailure(sandbox, run, ['CM_DB_PATH', 'CM_ROOT_DIR'], {
      forbidden: [SECRET],
    });
    expect(run.result.stdout + run.result.stderr).not.toContain(SECRET);
    expect(workspaceSnapshot(sandbox)).toEqual(before);
  });

  it('does not print a non-numeric CM_PORT value', () => {
    const sandbox = createSandbox({ withPidFile: true });
    writeEnv(sandbox, failureEnv(sandbox));
    const before = workspaceSnapshot(sandbox);
    const run = runScript(sandbox, 'scripts/stop.sh', {
      extraEnv: { CM_PORT: `${SECRET}_PORT` },
    });
    expect(run.result.status).not.toBe(0);
    expect(run.result.stderr).toBe(
      NON_NUMERIC_PORT_WARNING(envPathOf(sandbox)) +
        'ERROR: Invalid port number specified in CM_PORT or MCBD_PORT\n',
    );
    expect(run.result.stderr).not.toContain(SECRET);
    expect(workspaceSnapshot(sandbox)).toEqual(before);
  });

  it('keeps secrets out of the CM_PORT-only warning path', () => {
    const sandbox = createSandbox();
    writeEnv(sandbox, successEnv(sandbox, sandbox.envPort));
    const run = runScript(sandbox, 'scripts/stop.sh', {
      extraEnv: { CM_PORT: String(sandbox.otherPort), ...successExtras(sandbox, sandbox.otherPort, true) },
    });
    expect(run.result.status, run.result.stderr).toBe(0);
    expect(run.result.stdout + run.result.stderr).not.toContain(SECRET);
    expect(run.result.stderr).toBe(expectedPortWarning(envPathOf(sandbox), sandbox.otherPort));
  });
});

// =============================================================================
// I9': the mismatch hint names only keys and how to align, no command/target
// =============================================================================

describe('Issue #4916 I9: the mismatch hint is the same for every port combination', () => {
  const cmPortCases: Array<{ label: string; value: (s: Sandbox) => string | undefined }> = [
    { label: 'CM_PORT absent', value: () => undefined },
    { label: 'CM_PORT same as dotenv', value: (s) => String(s.envPort) },
    { label: 'CM_PORT different', value: (s) => String(s.otherPort) },
    { label: 'CM_PORT non-numeric', value: () => 'not-a-port' },
    { label: 'CM_PORT empty', value: () => '' },
  ];
  const mcbdCases: Array<{ label: string; value: (s: Sandbox) => string | undefined }> = [
    { label: 'MCBD_PORT absent', value: () => undefined },
    { label: 'MCBD_PORT present', value: (s) => String(s.otherPort) },
  ];
  const dotenvPortCases: Array<{ label: string; lines: (s: Sandbox) => string[] }> = [
    { label: '.env CM_PORT', lines: (s) => [`CM_PORT=${s.envPort}`] },
    { label: '.env MCBD_PORT only', lines: (s) => [`MCBD_PORT=${s.otherPort}`] },
    {
      label: '.env both CM_PORT and MCBD_PORT',
      lines: (s) => [`CM_PORT=${s.envPort}`, `MCBD_PORT=${s.otherPort}`],
    },
    { label: '.env no port', lines: () => [] },
    { label: '.env CM_PORT non-numeric', lines: () => ['CM_PORT=abc'] },
    { label: '.env CM_PORT quoted', lines: (s) => [`CM_PORT="${s.envPort}"`] },
  ];
  const keyCases: Array<{ label: string; keys: string[]; env: EnvOverrides }> = [
    { label: 'DB', keys: ['CM_DB_PATH'], env: { CM_DB_PATH: '/inherited/db.sqlite' } },
    { label: 'ROOT', keys: ['CM_ROOT_DIR'], env: { CM_ROOT_DIR: '/inherited/root' } },
    {
      label: 'both',
      keys: ['CM_DB_PATH', 'CM_ROOT_DIR'],
      env: { CM_DB_PATH: '/inherited/db.sqlite', CM_ROOT_DIR: '/inherited/root' },
    },
  ];
  const argCases: Array<{ label: string; args: string[] }> = [
    { label: 'no args', args: [] },
    { label: 'with args', args: ['--marker-4916', 'arg with space'] },
  ];
  const scriptNames = listShellFiles(path.join(REPO_ROOT, 'scripts')).map(
    (file) => path.basename(file),
  );

  for (const cmPortCase of cmPortCases) {
    for (const mcbdCase of mcbdCases) {
      for (const dotenvCase of dotenvPortCases) {
        it(`${cmPortCase.label} / ${mcbdCase.label} / ${dotenvCase.label}`, () => {
          const sandbox = createSandbox();
          for (const keyCase of keyCases) {
            for (const argCase of argCases) {
              writeEnv(
                sandbox,
                [
                  'CM_DB_PATH=/dotenv/db.sqlite',
                  'CM_ROOT_DIR=/dotenv/root',
                  ...dotenvCase.lines(sandbox),
                  `CM_AUTH_TOKEN_HASH=${SECRET}`,
                  '',
                ].join('\n'),
              );
              const extraEnv: EnvOverrides = { ...keyCase.env };
              const cmPort = cmPortCase.value(sandbox);
              if (cmPort !== undefined) extraEnv.CM_PORT = cmPort;
              const mcbdPort = mcbdCase.value(sandbox);
              if (mcbdPort !== undefined) extraEnv.MCBD_PORT = mcbdPort;
              const run = runScript(sandbox, 'scripts/stop.sh', {
                args: argCase.args,
                extraEnv,
              });
              assertFailure(sandbox, run, keyCase.keys, { forbidden: [SECRET] });
              expect(
                forbiddenHintFindings(run.result.stderr, sandbox.project, scriptNames, argCase.args, [
                  sandbox.envPort,
                  sandbox.otherPort,
                  3000,
                ]),
              ).toEqual([]);
            }
          }
        });
      }
    }
  }
});

describe('Issue #4916 I9: the hint names no command, target, port value, PID, status.sh, script name or argument', () => {
  const scriptNames = listShellFiles(path.join(REPO_ROOT, 'scripts')).map((file) => path.basename(file));

  it('prints a project path with spaces literally and unquoted', () => {
    const sandbox = createSandbox({ projectName: 'project with space' });
    writeEnv(sandbox, failureEnv(sandbox));
    const run = runScript(sandbox, 'scripts/stop.sh', {
      extraEnv: { CM_DB_PATH: '/inherited/db.sqlite' },
    });
    assertFailure(sandbox, run, ['CM_DB_PATH'], { forbidden: [SECRET] });
    expect(run.result.stderr).toContain(
      `HINT: Or make the value(s) in ${sandbox.project}/.env match the environment.`,
    );
    expect(run.result.stderr).not.toContain('\\ ');
  });

  it('has none of them and goes red for the r6 3-line hint (same function)', () => {
    const sandbox = createSandbox({ withPidFile: true });
    writeEnv(sandbox, failureEnv(sandbox));
    const args = ['--marker-4916', 'arg with space'];
    const run = runScript(sandbox, 'scripts/stop.sh', {
      args,
      extraEnv: { CM_DB_PATH: '/inherited/db.sqlite', CM_PORT: String(sandbox.otherPort) },
    });
    assertFailure(sandbox, run, ['CM_DB_PATH'], { forbidden: [SECRET] });
    expect(
      forbiddenHintFindings(run.result.stderr, sandbox.project, scriptNames, args, [
        sandbox.envPort,
        sandbox.otherPort,
        3000,
      ]),
    ).toEqual([]);
    expect(run.result.stderr).not.toContain(String(sandbox.serverPid));
    expect(run.result.stderr).not.toContain(String(sandbox.otherServerPid));
    const r6Hint = [
      'HINT: Unset CM_DB_PATH and run your command again in the same shell invocation: a separate invocation may inherit the value(s) again. (Also unset CM_PORT and MCBD_PORT unless you set them yourself for this run.)',
      `HINT: Before that, check which server it would act on (read-only; unset the same variables in that invocation too): ${sandbox.project}/scripts/status.sh`,
      `HINT: Or make the value(s) in ${sandbox.project}/.env match the environment.`,
    ].join('\n');
    expect(
      forbiddenHintFindings(r6Hint, sandbox.project, scriptNames, args, [
        sandbox.envPort,
        sandbox.otherPort,
      ]),
    ).toEqual(expect.arrayContaining(['status.sh']));
  });
});

describe('Issue #4916 I9: unsetting in the same shell lets the same command succeed', () => {
  for (const spec of STOP_SIDE_SPECS) {
    it(`${spec.id}: after unset in the same invocation`, async () => {
      const sandbox = createSandbox();
      writeEnv(sandbox, successEnv(sandbox, sandbox.envPort));
      const command = quotedCommand([spec.script, ...spec.args]);
      const outerScript = [
        command,
        'first=$?',
        'unset CM_DB_PATH CM_ROOT_DIR CM_PORT MCBD_PORT',
        command,
        'second=$?',
        'printf "FIRST=%s SECOND=%s\\n" "$first" "$second"',
      ].join('\n');
      const run = runShell(sandbox, outerScript, {
        extraEnv: {
          CM_DB_PATH: '/inherited/db.sqlite',
          CM_ROOT_DIR: '/inherited/root',
          CM_PORT: String(sandbox.otherPort),
          ...successExtras(sandbox, sandbox.envPort, needsListener(spec)),
        },
      });
      expect(run.result.status, run.result.stderr).toBe(0);
      expect(run.result.stdout).toContain('FIRST=1 SECOND=0');
      expect(run.result.stderr).toContain(
        expectedErrorStderr(sandbox.project, ['CM_DB_PATH', 'CM_ROOT_DIR']),
      );
      expect(run.result.stderr).not.toContain('WARNING:');
      if (spec.daemon) await waitForLogLine(sandbox, 'npm start');
      const calls = readCalls(sandbox);
      if (needsListener(spec)) {
        expect(calls).toContain(lsofLine(sandbox.envPort));
        expect(calls).toContain(`kill ${sandbox.serverPid}`);
        expect(calls.some((line) => line.includes(`-iTCP:${sandbox.otherPort}`))).toBe(false);
        expect(calls).not.toContain(`kill ${sandbox.otherServerPid}`);
      } else if (spec.id === 'start.sh foreground' || spec.id === 'build-and-start.sh foreground') {
        expect(calls).toContain('npm start');
      } else if (spec.daemon) {
        expect(calls).toContain(lsofLine(sandbox.envPort));
        expect(calls).toContain('nohup npm start');
      }
    });
  }
});

describe('Issue #4916 I10: status.sh works from another worktree-shaped directory', () => {
  it('shows the emitting worktree port and PID when run from another directory', () => {
    const sandbox = createSandbox({ withPidFile: true });
    writeEnv(sandbox, failureEnv(sandbox));
    fs.writeFileSync(
      path.join(sandbox.other, '.env'),
      [
        `CM_DB_PATH=${path.join(sandbox.other, 'other.db')}`,
        `CM_ROOT_DIR=${path.join(sandbox.other, 'other-root')}`,
        `CM_PORT=${sandbox.otherPort}`,
        `CM_AUTH_TOKEN_HASH=${SECRET}_OTHER`,
        '',
      ].join('\n'),
    );
    fs.mkdirSync(path.join(sandbox.other, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(sandbox.other, 'logs/server.pid'), `${sandbox.otherServerPid}\n`);
    const statusScript = path.join(sandbox.project, 'scripts/status.sh');

    const statusResult = spawnSync('/bin/bash', [statusScript], {
      cwd: sandbox.other,
      env: baseEnv(sandbox, { extra: successExtras(sandbox, sandbox.envPort, true) }),
      encoding: 'utf8',
      timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
    });
    assertSubprocessCompleted(statusResult, 'status.sh from another directory');
    expect(statusResult.status, statusResult.stderr).toBe(0);
    expect(statusResult.stdout).toContain(`Project: ${sandbox.project}`);
    expect(statusResult.stdout).toContain(`  Port: ${sandbox.envPort}`);
    expect(statusResult.stdout).toContain(`  PID: ${sandbox.serverPid}`);
    expect(statusResult.stdout).toContain(`PID file (logs/server.pid): ${sandbox.serverPid}`);
    expect(statusResult.stdout).not.toContain(String(sandbox.otherPort));
    expect(statusResult.stdout).not.toContain(String(sandbox.otherServerPid));
  });
});

describe('Issue #4916: documentation has no env -u CM_ example', () => {
  const DOC_FILES = [
    '.claude/skills/rebuild/SKILL.md',
    'docs/DEPLOYMENT.md',
    'docs/en/DEPLOYMENT.md',
    'docs/user-guide/uat-isolation.md',
    'docs/en/user-guide/uat-isolation.md',
  ] as const;

  it('has no env -u CM_ example', () => {
    for (const rel of DOC_FILES) {
      expect(unsafeFixedEnvHintLines(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')), rel).toEqual([]);
    }
  });

  it('goes red for the old fixed example (same function)', () => {
    expect(
      unsafeFixedEnvHintLines(
        '- `env -u CM_DB_PATH -u CM_ROOT_DIR ./scripts/stop.sh && env -u CM_DB_PATH -u CM_ROOT_DIR ./scripts/build-and-start.sh --daemon`',
      ),
    ).toHaveLength(1);
    expect(unsafeFixedEnvHintLines('env -u CM_DB_PATH -u CM_PORT ./scripts/stop.sh')).toHaveLength(1);
  });

  it('has an Issue #4916 section in SKILL.md and DEPLOYMENT ja/en without a target-check sentence or PID', () => {
    for (const rel of ['.claude/skills/rebuild/SKILL.md', 'docs/DEPLOYMENT.md', 'docs/en/DEPLOYMENT.md']) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(auditIssue4916Document(content), rel).toEqual([]);
    }
  });

  it('goes red when the section is removed or still has the r6 target check (same function)', () => {
    const skill = fs.readFileSync(path.join(REPO_ROOT, '.claude/skills/rebuild/SKILL.md'), 'utf8');
    const section = extractIssue4916Section(skill);
    expect(section).not.toBe('');
    expect(auditIssue4916Document(skill.replace(section, ''))).toEqual(
      expect.arrayContaining(['missing section']),
    );
    const r6Section = [
      '## ⚠️ 継いだ CM_DB_PATH / CM_ROOT_DIR が .env と食い違うとき（Issue #4916）',
      'CM_DB_PATH / CM_ROOT_DIR と .env が食い違えば unset するか .env を合わせます。',
      'status.sh で当たる相手（port の待ち受け・logs/server.pid のプロセス・PM2）を確かめてから流し直します。',
      'status.sh / health-check.sh は警告だけです。',
    ].join('\n');
    expect(auditIssue4916Section(r6Section)).toEqual(
      expect.arrayContaining(['server.pid', 'status.sh']),
    );
  });

  it('rejects warning sentences that also tell the reader to check or rerun (same function)', () => {
    const prefix = [
      '## Issue #4916',
      'CM_DB_PATH / CM_ROOT_DIR と .env が食い違えば unset するか .env を合わせます。',
    ];
    const ja = [
      ...prefix,
      '`status.sh` / `health-check.sh` は警告だけなので、`status.sh` で当たる相手を確かめてから流し直す。',
    ].join('\n');
    expect(auditIssue4916Section(ja)).toEqual(expect.arrayContaining(['status.sh']));
    const en = [
      '## Issue #4916',
      'When CM_DB_PATH or CM_ROOT_DIR disagrees with .env, unset it or align .env.',
      '`status.sh` / `health-check.sh` only warn because they are read-only, so check which server status.sh targets and rerun.',
    ].join('\n');
    expect(auditIssue4916Section(en)).toEqual(expect.arrayContaining(['status.sh']));
  });
});

// =============================================================================
// I8: export shape, internal cleanup, set -e compatibility
// =============================================================================

describe('Issue #4916 I8: load-env.sh keeps its export shape and cleans up', () => {
  it('keeps raw .env quoting in exported values and is silent when there is no mismatch', () => {
    const sandbox = createSandbox();
    writeEnv(
      sandbox,
      `CM_DB_PATH="${sandbox.project}/data/test.db"\nCM_AUTH_TOKEN_HASH=${SECRET}\n`,
    );
    const run = runShell(
      sandbox,
      'source "$PWD/scripts/load-env.sh"; rc=$?; printf "%s\\n" "$CM_DB_PATH"; exit $rc',
      { extraEnv: {} },
    );
    expect(run.result.status, run.result.stderr).toBe(0);
    expect(run.result.stderr).toBe('');
    expect(run.result.stdout).toBe(`"${sandbox.project}/data/test.db"\n`);
  });

  it('leaves no internal variables or functions behind on failure or success', () => {
    const sandbox = createSandbox();
    writeEnv(sandbox, `CM_DB_PATH=${sandbox.project}/data/test.db\nCM_ROOT_DIR=${sandbox.project}/repos\n`);
    const probe = [
      'source "$PWD/scripts/load-env.sh"',
      'rc=$?',
      'printf "rc=%s\\n" "$rc"',
      'printf "vars=%s\\n" "$(compgen -v | grep -Ec "^(_LOAD_ENV_|line$|var_name$)")"',
      'printf "funcs=%s\\n" "$(compgen -A function | grep -Ec "^_load_env_")"',
    ].join('\n');
    const mismatch = runShell(sandbox, probe, { extraEnv: { CM_DB_PATH: '/inherited/db.sqlite' } });
    expect(mismatch.result.status, mismatch.result.stderr).toBe(0);
    expect(mismatch.result.stdout).toBe('rc=1\nvars=0\nfuncs=0\n');
    const ok = runShell(sandbox, probe, { extraEnv: {} });
    expect(ok.result.status, ok.result.stderr).toBe(0);
    expect(ok.result.stdout).toBe('rc=0\nvars=0\nfuncs=0\n');
  });

  it('works under set -e when guarded, and fails cleanly under set -e', () => {
    const sandbox = createSandbox();
    writeEnv(sandbox, `CM_DB_PATH=${sandbox.project}/data/test.db\n`);
    const ok = runShell(sandbox, 'set -e; source "$PWD/scripts/load-env.sh"; echo after', { extraEnv: {} });
    expect(ok.result.status, ok.result.stderr).toBe(0);
    expect(ok.result.stdout).toBe('after\n');
    const bad = runShell(sandbox, 'set -e; source "$PWD/scripts/load-env.sh" || exit 1; echo after', {
      extraEnv: { CM_DB_PATH: '/inherited/db.sqlite' },
    });
    expect(bad.result.status).toBe(1);
    expect(bad.result.stdout).toBe('');
  });
});

// =============================================================================
// status.sh / health-check.sh: warn only, stdout and exit unchanged
// =============================================================================

type ReadOnlyId = 'status.sh' | 'health-check.sh';

const READ_ONLY_SPECS: ReadonlyArray<{ id: ReadOnlyId; script: string }> = [
  { id: 'status.sh', script: 'scripts/status.sh' },
  { id: 'health-check.sh', script: 'scripts/health-check.sh' },
];

function expectedStatusStdout(
  sandbox: Sandbox,
  port: number,
  dbPath: string,
  options: { pm2?: boolean; pidFilePid?: number } = {},
): string {
  const lines = [
    'CommandMate Status',
    '==================',
    `Project: ${sandbox.project}`,
    '',
  ];
  if (options.pm2) {
    lines.push('PM2 Status:', 'commandmate online', '');
  }
  lines.push(
    'Process:',
    `  Port: ${port}`,
    `  PID: ${sandbox.serverPid}`,
    '',
  );
  if (options.pidFilePid !== undefined) {
    lines.push(
      `PID file (logs/server.pid): ${options.pidFilePid}`,
      '  stop-server.sh, and stop.sh when PM2 is not installed, also stop this process if it runs from this checkout and serves no other port.',
      '',
    );
  }
  lines.push(
    'Health Check:',
    '  ✓ Application is healthy (HTTP 200)',
    '',
    'Database:',
    `  Path: ${dbPath}`,
    '  Size: 4.0K',
    '',
    '',
  );
  return lines.join('\n');
}

function expectedHealthStdout(port: number, dbPath: string): string {
  return [
    'CommandMate Health Check',
    '==============================',
    '',
    'Checking if application is running... ✓',
    'Checking HTTP endpoint... ✓ (HTTP 200)',
    `Checking database... ✓ (${dbPath})`,
    'Checking disk space... ✓ (40% used)',
    'Checking memory... ✓ (40% used)',
    '',
    'Overall: ✓ Healthy',
    '',
  ].join('\n');
}

function expectedReadOnlyStdout(sandbox: Sandbox, id: ReadOnlyId, port: number, dbPath: string): string {
  return id === 'status.sh' ? expectedStatusStdout(sandbox, port, dbPath) : expectedHealthStdout(port, dbPath);
}

function expectedReadOnlyCalls(port: number): string[] {
  return [
    lsofLine(port),
    `curl -s -o /dev/null -w %{http_code} http://localhost:${port}/`,
  ];
}

describe('Issue #4916: status.sh and health-check.sh only warn on a mismatch', () => {
  for (const { id, script } of READ_ONLY_SPECS) {
    describe(id, () => {
      it('warns on CM_DB_PATH mismatch and keeps stdout/exit/calls unchanged', () => {
        const sandbox = createSandbox();
        const envDb = path.join(sandbox.project, 'env.sqlite');
        const dotenvDb = path.join(sandbox.project, 'dotenv.sqlite');
        fs.writeFileSync(envDb, 'db');
        fs.writeFileSync(dotenvDb, 'db');
        writeEnv(
          sandbox,
          [
            `CM_DB_PATH=${dotenvDb}`,
            `CM_ROOT_DIR=${sandbox.project}/repos`,
            `CM_PORT=${sandbox.envPort}`,
            `CM_AUTH_TOKEN_HASH=${SECRET}`,
            '',
          ].join('\n'),
        );
        const run = runScript(sandbox, script, {
          extraEnv: { CM_DB_PATH: envDb, ...successExtras(sandbox, sandbox.envPort, true) },
        });
        expect(run.result.status, run.result.stderr).toBe(0);
        expect(run.result.stdout).toBe(expectedReadOnlyStdout(sandbox, id, sandbox.envPort, envDb));
        expect(run.result.stderr).toBe(
          expectedErrorStderr(sandbox.project, ['CM_DB_PATH']) + READ_ONLY_WARNING,
        );
        expect(readCalls(sandbox)).toEqual(expectedReadOnlyCalls(sandbox.envPort));
        expect(run.result.stdout + run.result.stderr).not.toContain(SECRET);
      });

      it('warns on CM_ROOT_DIR mismatch and keeps stdout/exit/calls unchanged', () => {
        const sandbox = createSandbox();
        const dotenvDb = path.join(sandbox.project, 'dotenv.sqlite');
        fs.writeFileSync(dotenvDb, 'db');
        writeEnv(
          sandbox,
          [
            `CM_DB_PATH=${dotenvDb}`,
            `CM_ROOT_DIR=${sandbox.project}/repos`,
            `CM_PORT=${sandbox.envPort}`,
            `CM_AUTH_TOKEN_HASH=${SECRET}`,
            '',
          ].join('\n'),
        );
        const run = runScript(sandbox, script, {
          extraEnv: { CM_ROOT_DIR: '/inherited/root', ...successExtras(sandbox, sandbox.envPort, true) },
        });
        expect(run.result.status, run.result.stderr).toBe(0);
        expect(run.result.stdout).toBe(expectedReadOnlyStdout(sandbox, id, sandbox.envPort, dotenvDb));
        expect(run.result.stderr).toBe(
          expectedErrorStderr(sandbox.project, ['CM_ROOT_DIR']) + READ_ONLY_WARNING,
        );
        expect(readCalls(sandbox)).toEqual(expectedReadOnlyCalls(sandbox.envPort));
        expect(run.result.stdout + run.result.stderr).not.toContain(SECRET);
      });

      it('only warns on a CM_PORT-only mismatch and uses the environment port', () => {
        const sandbox = createSandbox();
        const dotenvDb = path.join(sandbox.project, 'dotenv.sqlite');
        fs.writeFileSync(dotenvDb, 'db');
        writeEnv(
          sandbox,
          [
            `CM_DB_PATH=${dotenvDb}`,
            `CM_ROOT_DIR=${sandbox.project}/repos`,
            `CM_PORT=${sandbox.envPort}`,
            `CM_AUTH_TOKEN_HASH=${SECRET}`,
            '',
          ].join('\n'),
        );
        const run = runScript(sandbox, script, {
          extraEnv: { CM_PORT: String(sandbox.otherPort), ...successExtras(sandbox, sandbox.otherPort, true) },
        });
        expect(run.result.status, run.result.stderr).toBe(0);
        expect(run.result.stdout).toBe(expectedReadOnlyStdout(sandbox, id, sandbox.otherPort, dotenvDb));
        expect(run.result.stderr).toBe(expectedPortWarning(envPathOf(sandbox), sandbox.otherPort));
        expect(readCalls(sandbox)).toEqual(expectedReadOnlyCalls(sandbox.otherPort));
      });

      it('is silent for a same-location spelling difference', () => {
        const sandbox = createSandbox();
        const dotenvDb = path.join(sandbox.project, 'dotenv.sqlite');
        fs.writeFileSync(dotenvDb, 'db');
        writeEnv(
          sandbox,
          [
            'CM_DB_PATH=./dotenv.sqlite',
            'CM_ROOT_DIR=./repos',
            `CM_PORT=${sandbox.envPort}`,
            `CM_AUTH_TOKEN_HASH=${SECRET}`,
            '',
          ].join('\n'),
        );
        const run = runScript(sandbox, script, {
          extraEnv: {
            CM_DB_PATH: dotenvDb,
            CM_ROOT_DIR: path.join(sandbox.project, 'repos'),
            ...successExtras(sandbox, sandbox.envPort, true),
          },
        });
        expect(run.result.status, run.result.stderr).toBe(0);
        expect(run.result.stderr).toBe('');
        expect(run.result.stdout).toBe(expectedReadOnlyStdout(sandbox, id, sandbox.envPort, dotenvDb));
        expect(readCalls(sandbox)).toEqual(expectedReadOnlyCalls(sandbox.envPort));
      });

      it('is silent when .env has none of the keys', () => {
        const sandbox = createSandbox();
        const envDb = path.join(sandbox.project, 'env.sqlite');
        fs.writeFileSync(envDb, 'db');
        writeEnv(sandbox, `CM_AUTH_TOKEN_HASH=${SECRET}\n`);
        const run = runScript(sandbox, script, {
          extraEnv: {
            CM_DB_PATH: envDb,
            CM_ROOT_DIR: '/inherited/root',
            CM_PORT: String(sandbox.envPort),
            ...successExtras(sandbox, sandbox.envPort, true),
          },
        });
        expect(run.result.status, run.result.stderr).toBe(0);
        expect(run.result.stderr).toBe('');
        expect(run.result.stdout).toBe(expectedReadOnlyStdout(sandbox, id, sandbox.envPort, envDb));
        expect(readCalls(sandbox)).toEqual(expectedReadOnlyCalls(sandbox.envPort));
      });
    });
  }
});

// =============================================================================
// I10: status.sh shows the three targets and never signals
// =============================================================================

describe('Issue #4916 I10: status.sh shows PM2, the port listener and the PID file process', () => {
  it('shows all three targets together and never sends a signal or a non-read pm2 command', () => {
    const sandbox = createSandbox({ withPidFile: true });
    const dotenvDb = path.join(sandbox.project, 'dotenv.sqlite');
    fs.writeFileSync(dotenvDb, 'db');
    fs.writeFileSync(path.join(sandbox.project, 'logs/server.pid'), `${sandbox.otherServerPid}\n`);
    writeEnv(
      sandbox,
      [
        `CM_DB_PATH=${dotenvDb}`,
        `CM_ROOT_DIR=${sandbox.project}/repos`,
        `CM_PORT=${sandbox.envPort}`,
        `CM_AUTH_TOKEN_HASH=${SECRET}`,
        '',
      ].join('\n'),
    );
    const run = runScript(sandbox, 'scripts/status.sh', {
      pm2: true,
      extraEnv: {
        FAKE_PM2_LIST: 'commandmate',
        FAKE_PS_ALIVE_PIDS: `${sandbox.serverPid} ${sandbox.otherServerPid}`,
        ...successExtras(sandbox, sandbox.envPort, true),
      },
    });
    expect(run.result.status, run.result.stderr).toBe(0);
    expect(run.result.stderr).toBe('');
    expect(run.result.stdout).toBe(
      expectedStatusStdout(sandbox, sandbox.envPort, dotenvDb, {
        pm2: true,
        pidFilePid: sandbox.otherServerPid,
      }),
    );
    const calls = readCalls(sandbox);
    expect(calls).toContain('pm2 list');
    expect(calls).toContain('pm2 status commandmate');
    expect(calls.filter((line) => line.startsWith('kill '))).toEqual([]);
    expect(
      calls.filter(
        (line) =>
          line.startsWith('pm2 ') &&
          !line.startsWith('pm2 list') &&
          !line.startsWith('pm2 status'),
      ),
    ).toEqual([]);
  });

  const pidFileCases: Array<{ label: string; content: ((s: Sandbox) => string) | null }> = [
    { label: 'missing', content: null },
    { label: 'dead', content: (s) => `${s.otherServerPid}\n` },
    { label: 'non-numeric', content: () => 'not-a-pid\n' },
  ];

  for (const item of pidFileCases) {
    it(`omits the PID file section when logs/server.pid is ${item.label}`, () => {
      const sandbox = createSandbox();
      const dotenvDb = path.join(sandbox.project, 'dotenv.sqlite');
      fs.writeFileSync(dotenvDb, 'db');
      writeEnv(
        sandbox,
        [
          `CM_DB_PATH=${dotenvDb}`,
          `CM_ROOT_DIR=${sandbox.project}/repos`,
          `CM_PORT=${sandbox.envPort}`,
          `CM_AUTH_TOKEN_HASH=${SECRET}`,
          '',
        ].join('\n'),
      );
      if (item.content !== null) {
        fs.writeFileSync(path.join(sandbox.project, 'logs/server.pid'), item.content(sandbox));
      }
      const run = runScript(sandbox, 'scripts/status.sh', {
        extraEnv: {
          FAKE_PS_ALIVE_PIDS: String(sandbox.serverPid),
          ...successExtras(sandbox, sandbox.envPort, true),
        },
      });
      expect(run.result.status, run.result.stderr).toBe(0);
      expect(run.result.stderr).toBe('');
      expect(run.result.stdout).toBe(expectedStatusStdout(sandbox, sandbox.envPort, dotenvDb));
      expect(run.result.stdout).not.toContain('PID file (logs/server.pid):');
      expect(readCalls(sandbox).filter((line) => line.startsWith('kill '))).toEqual([]);
    });
  }
});

// =============================================================================
// I1: indirect paths and /rebuild chain
// =============================================================================

describe('Issue #4916 I1: indirect stop paths and the /rebuild chain do not stop or build', () => {
  it('/rebuild shape stop.sh && build-and-start.sh --daemon fails before either side runs', () => {
    const sandbox = createSandbox({ withPidFile: true });
    writeEnv(sandbox, failureEnv(sandbox));
    const before = workspaceSnapshot(sandbox);
    const run = runShell(sandbox, './scripts/stop.sh && ./scripts/build-and-start.sh --daemon', {
      extraEnv: { CM_DB_PATH: '/inherited/db.sqlite' },
    });
    expect(run.result.status).not.toBe(0);
    expect(run.result.stdout).toBe('');
    expect(run.result.stderr).toBe(
      expectedErrorStderr(sandbox.project, ['CM_DB_PATH']),
    );
    expect(readCalls(sandbox)).toEqual([]);
    expect(workspaceSnapshot(sandbox)).toEqual(before);
  });

  it('restart.sh (no pm2) fails through stop.sh and start.sh without killing or building', () => {
    const sandbox = createSandbox({ withPidFile: true });
    writeEnv(sandbox, failureEnv(sandbox));
    const before = workspaceSnapshot(sandbox);
    const run = runScript(sandbox, 'scripts/restart.sh', {
      extraEnv: { CM_DB_PATH: '/inherited/db.sqlite' },
    });
    expect(run.result.status).not.toBe(0);
    // Issue #4919: no start after a stop that failed.
    expect(run.result.stdout).toBe('Restarting CommandMate...\nStopping...\n');
    expect(run.result.stderr).toBe(expectedErrorStderr(sandbox.project, ['CM_DB_PATH']));
    expect(readCalls(sandbox)).toEqual([]);
    expect(workspaceSnapshot(sandbox)).toEqual(before);
  });

  it('setup.sh reaches the guarded build-and-start.sh --daemon line (not executed)', () => {
    const setup = fs.readFileSync(path.join(REPO_ROOT, 'scripts/setup.sh'), 'utf8');
    const executable = setup.split('\n').filter((line) => !/^\s*(#|$)/.test(line));
    expect(executable).toContain('./scripts/build-and-start.sh --daemon');
    const audit = auditLoadEnvConsumers(path.join(REPO_ROOT, 'scripts'));
    expect(audit.consumers.find((c) => c.file === 'build-and-start.sh')?.guard).toBe('exit');
  });
});

describe('Issue #4916 r5: restart-nobuild uses the .env updated between stop and start', () => {
  for (const key of ['CM_ROOT_DIR', 'CM_DB_PATH'] as const) {
    it(`reads the new .env ${key} for start after stop`, async () => {
      const sandbox = createSandbox();
      const base = {
        CM_DB_PATH: `${sandbox.project}/old.db`,
        CM_ROOT_DIR: `${sandbox.project}/old-root`,
        CM_PORT: String(sandbox.envPort),
      };
      const updated = {
        ...base,
        [key]: key === 'CM_DB_PATH' ? `${sandbox.project}/new.db` : `${sandbox.project}/new-root`,
      };
      const envFrom = (values: Record<string, string>): string =>
        [
          `CM_DB_PATH=${values.CM_DB_PATH}`,
          `CM_ROOT_DIR=${values.CM_ROOT_DIR}`,
          `CM_PORT=${values.CM_PORT}`,
          `CM_AUTH_TOKEN_HASH=${SECRET}`,
          '',
        ].join('\n');
      writeEnv(sandbox, envFrom(base));
      const marker = path.join(sandbox.root, 'new.env');
      fs.writeFileSync(marker, envFrom(updated));
      const hook = path.join(sandbox.root, 'sleep-hook.sh');
      writeExecutable(
        hook,
        ['#!/bin/bash', 'if [ -f "$FAKE_HOOK_ONCE" ]; then mv "$FAKE_HOOK_ONCE" "$FAKE_HOOK_TARGET"; fi', ''].join('\n'),
      );
      const npmEnvLog = path.join(sandbox.root, 'npm-env.log');
      const lsofEnvLog = path.join(sandbox.root, 'lsof-env.log');
      const spec = STOP_SIDE_SPECS.find(
        (candidate) => candidate.id === 'restart-nobuild.sh',
      ) as ScriptSpec;
      const run = runScript(sandbox, spec.script, {
        extraEnv: {
          FAKE_SLEEP_HOOK: hook,
          FAKE_HOOK_ONCE: marker,
          FAKE_HOOK_TARGET: envPathOf(sandbox),
          FAKE_NPM_ENV_LOG: npmEnvLog,
          FAKE_LSOF_ENV_LOG: lsofEnvLog,
          ...successExtras(sandbox, sandbox.envPort, true),
        },
      });
      await assertSuccess(sandbox, spec, run, {
        expectedStderr: '',
        port: sandbox.envPort,
      });
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.readFileSync(envPathOf(sandbox), 'utf8')).toBe(envFrom(updated));
      const npmLines = fs
        .readFileSync(npmEnvLog, 'utf8')
        .split('\n')
        .filter((line) => line !== '');
      expect(npmLines).toEqual([
        `npm CM_DB_PATH=${updated.CM_DB_PATH}|CM_ROOT_DIR=${updated.CM_ROOT_DIR}`,
      ]);
      const lsofLines = fs
        .readFileSync(lsofEnvLog, 'utf8')
        .split('\n')
        .filter((line) => line !== '');
      const oldLine = `lsof CM_DB_PATH=${base.CM_DB_PATH}|CM_ROOT_DIR=${base.CM_ROOT_DIR}`;
      const newLine = `lsof CM_DB_PATH=${updated.CM_DB_PATH}|CM_ROOT_DIR=${updated.CM_ROOT_DIR}`;
      expect(lsofLines).toHaveLength(4);
      expect(lsofLines.slice(0, lsofLines.length - 2)).toEqual(
        Array.from({ length: lsofLines.length - 2 }, () => oldLine),
      );
      expect(lsofLines.slice(-2)).toEqual([newLine, newLine]);
    });
  }
});
