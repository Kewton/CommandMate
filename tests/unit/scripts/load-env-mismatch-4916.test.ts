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
_cm_port=""
for _cm_a in "$@"; do
  case "$_cm_a" in
    -iTCP:*) _cm_port="\${_cm_a#-iTCP:}" ;;
  esac
done
if [ -n "\${FAKE_LSOF_MAP:-}" ]; then
  while IFS=: read -r _cm_mp _cm_mp_pid; do
    [ -n "$_cm_mp" ] || continue
    [ "$_cm_mp" = "$_cm_port" ] || continue
    if [ -f "$FAKE_STATE_DIR/killed" ] && grep -qx -- "$_cm_mp_pid" "$FAKE_STATE_DIR/killed"; then
      continue
    fi
    printf '%s\\n' "$_cm_mp_pid"
  done <<EOF
\${FAKE_LSOF_MAP}
EOF
elif [ -n "\${FAKE_LSOF_PORT:-}" ] && [ "$_cm_port" = "$FAKE_LSOF_PORT" ] && [ -n "\${FAKE_LSOF_PIDS:-}" ]; then
  for _cm_p in $FAKE_LSOF_PIDS; do
    if [ -f "$FAKE_STATE_DIR/killed" ] && grep -qx -- "$_cm_p" "$FAKE_STATE_DIR/killed"; then
      continue
    fi
    printf '%s\\n' "$_cm_p"
  done
fi
exit 0
`;

const FAKE_TOOL = (name: string): string => `#!/bin/bash
printf '${name} %s\\n' "$*" >> "$FAKE_LOG"
exit 0
`;

const FAKE_NPM = `#!/bin/bash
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
printf '%s\\n' 'node dist/server/server.js'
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
function spawnIdleChild(sandbox: { home: string; tmp: string }): ChildProcess {
  const child = spawn('/bin/sleep', ['60'], {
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
  const serverChild = spawnIdleChild({ home, tmp });
  const otherServerChild = spawnIdleChild({ home, tmp });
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
  writeExecutable(path.join(bin, 'sleep'), FAKE_TOOL('sleep'));
  writeExecutable(path.join(bin, 'ps'), FAKE_PS);
  writeExecutable(path.join(bin, 'df'), FAKE_DF);
  writeExecutable(path.join(bin, 'du'), FAKE_DU);
  writeExecutable(path.join(bin, 'free'), FAKE_FREE);
  writeExecutable(path.join(binWithPm2, 'pm2'), FAKE_TOOL('pm2'));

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

function lsofMapFor(sandbox: Sandbox): string {
  return `${sandbox.envPort}:${sandbox.serverPid}\n${sandbox.otherPort}:${sandbox.otherServerPid}`;
}

function hintCommandsFrom(stderr: string): { inherited: string; meant: string } {
  const lines = stderr.split('\n');
  const inheritedPrefix = 'HINT: If CM_PORT was inherited too: ';
  const inheritedLine = lines.find((line) => line.startsWith(inheritedPrefix));
  const meantLine = lines.find((line) => /^HINT: If you meant port \d+: /.test(line));
  if (!inheritedLine) throw new Error(`no inherited HINT line:\n${stderr}`);
  if (!meantLine) throw new Error(`no meant-port HINT line:\n${stderr}`);
  return {
    inherited: inheritedLine.slice(inheritedPrefix.length),
    meant: meantLine.replace(/^HINT: If you meant port \d+: /, ''),
  };
}

function singleHintCommandFrom(stderr: string): string {
  const prefix = 'HINT: Run the same command with inherited values unset: ';
  const line = stderr.split('\n').find((candidate) => candidate.startsWith(prefix));
  if (!line) throw new Error(`no single HINT line:\n${stderr}`);
  return line.slice(prefix.length);
}

function runHintCommand(sandbox: Sandbox, command: string, extraEnv: EnvOverrides = {}): RunResult {
  const result = spawnSync('/bin/bash', ['-c', command], {
    cwd: sandbox.project,
    env: baseEnv(sandbox, { extra: extraEnv }),
    encoding: 'utf8',
    timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  });
  assertSubprocessCompleted(result, `hint: ${command}`);
  return { result, command };
}

function expectHintsKillOnlyChosenPort(
  delta: readonly string[],
  chosenPort: number,
  chosenPid: number,
  otherPort: number,
  otherPid: number,
): void {
  const lsofLines = delta.filter((line) => line.startsWith('lsof '));
  expect(lsofLines.length).toBeGreaterThan(0);
  for (const line of lsofLines) expect(line).toBe(lsofLine(chosenPort));
  expect(delta).toContain(`kill ${chosenPid}`);
  expect(delta).not.toContain(`kill ${otherPid}`);
  expect(delta.some((line) => line.includes(`-iTCP:${otherPort}`))).toBe(false);
}

function unsafeFixedEnvHintLines(content: string): string[] {
  return content
    .split('\n')
    .filter(
      (line) =>
        /\benv\b[^\n]*\s-u\s+CM_(?:DB_PATH|ROOT_DIR)\b/.test(line) && !line.includes('CM_PORT'),
    );
}

interface PortChoice {
  value: string;
  numeric: boolean;
}

function expectedErrorStderr(
  envPath: string,
  keys: readonly string[],
  command: string,
  options: { portChoice?: PortChoice } = {},
): string {
  const lines = keys.map(
    (key) =>
      `ERROR: ${key} in the environment differs from .env (${envPath}); refusing to continue with an inherited value.`,
  );
  const unsetArgs = keys.map((key) => `-u ${key}`).join(' ');
  if (options.portChoice) {
    lines.push(
      'HINT: CM_PORT is also set in the environment; the line you choose decides which server is stopped or started.',
    );
    lines.push(`HINT: If CM_PORT was inherited too: env ${unsetArgs} -u CM_PORT ${command}`);
    if (options.portChoice.numeric) {
      lines.push(
        `HINT: If you meant port ${options.portChoice.value}: env ${unsetArgs} CM_PORT=${options.portChoice.value} ${command}`,
      );
    }
  } else {
    lines.push(`HINT: Run the same command with inherited values unset: env ${unsetArgs} ${command}`);
  }
  lines.push(`HINT: Or make the value(s) in ${envPath} match the environment.`);
  return `${lines.join('\n')}\n`;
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

const FAILURE_STDOUT: Partial<Record<ScriptId, string>> = {};

function lsofLine(port: number): string {
  return `lsof -nP -iTCP:${port} -sTCP:LISTEN -t`;
}

function expectedSuccessCalls(spec: ScriptSpec, sandbox: Sandbox, port: number, startedPid?: number): string[] {
  const lsof = lsofLine(port);
  const tail = (pid: number): string[] => ['nohup npm start', 'npm start', 'sleep 1', 'sleep 3', `kill -0 ${pid}`];
  switch (spec.id) {
    case 'stop.sh':
      return [lsof, `kill ${sandbox.serverPid}`, `kill -0 ${sandbox.serverPid}`];
    case 'stop-server.sh':
      return [lsof, `kill ${sandbox.serverPid}`, `kill -0 ${sandbox.serverPid}`, lsof];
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
        lsof,
        `kill ${sandbox.serverPid}`,
        `kill -0 ${sandbox.serverPid}`,
        lsof,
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
          'To stop:       ./scripts/stop-server.sh',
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
          'To stop:       ./scripts/stop-server.sh',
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
    portChoice?: PortChoice;
    stdout?: string;
    forbidden?: string[];
    failureCommand?: string;
  } = {},
): void {
  expect(run.result.status, run.result.stderr).not.toBe(0);
  expect(run.result.stdout).toBe(options.stdout ?? '');
  expect(run.result.stderr).toBe(
    expectedErrorStderr(envPathOf(sandbox), keys, options.failureCommand ?? run.command, {
      portChoice: options.portChoice,
    }),
  );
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
      if (/\\\s*$/.test(raw)) {
        buffer += `${raw.replace(/\\\s*$/, ' ')} `;
        return;
      }
      logicalLines.push({ line: bufferStart, text: buffer + raw });
      buffer = '';
    });
    if (buffer !== '') logicalLines.push({ line: bufferStart, text: buffer });
    logicalLines.forEach(({ line, text }) => {
      const trimmed = text.trim();
      if (trimmed === '' || trimmed.startsWith('#')) return;
      if (!trimmed.includes('load-env.sh')) return;
      if (!/(^|[;&|]\s*)(source|\.)\s+/.test(trimmed)) return;
      let guard: LoadEnvConsumer['guard'] = 'none';
      if (/\|\|\s*exit\s+1\s*$/.test(trimmed)) guard = 'exit';
      else if (/\|\|\s*echo\s+["']WARNING:/.test(trimmed) && />&2\s*$/.test(trimmed)) guard = 'warning';
      consumers.push({ file: relative, line, guard });
      if (guard === 'none') {
        violations.push(`${relative}:${line} sources load-env.sh without a guard`);
      } else if (guard === 'warning' && relative !== 'status.sh' && relative !== 'health-check.sh') {
        violations.push(`${relative}:${line} uses a warning-only guard outside status.sh / health-check.sh`);
      } else if (guard === 'exit' && (relative === 'status.sh' || relative === 'health-check.sh')) {
        violations.push(`${relative}:${line} exits instead of warning`);
      }
    });
  }
  return { consumers, violations };
}

describe('Issue #4916 I7: every source of load-env.sh carries its guard', () => {
  it('counts the real consumers from scripts/ and pins each guard', () => {
    const audit = auditLoadEnvConsumers(path.join(REPO_ROOT, 'scripts'));
    expect(audit.violations).toEqual([]);
    expect(audit.consumers.map((c) => `${c.file}:${c.guard}`)).toEqual([
      'build-and-start.sh:exit',
      'health-check.sh:warning',
      'restart-nobuild.sh:exit',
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
// I1/I2/I3/I4/I5/I6/I8: stop-side scripts
// =============================================================================

describe('Issue #4916: stop-side scripts refuse inherited CM_DB_PATH / CM_ROOT_DIR mismatches', () => {
  for (const spec of STOP_SIDE_SPECS) {
    describe(spec.id, () => {
      const failureCommandOf = (): string => quotedCommand([spec.script, ...spec.args]);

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
          failureCommand: failureCommandOf(),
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
          failureCommand: failureCommandOf(),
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
          failureCommand: failureCommandOf(),
          forbidden: [SECRET, '/dotenv/db.sqlite', '/inherited/db.sqlite', '/inherited/root'],
        });
        expect(workspaceSnapshot(sandbox)).toEqual(before);
      });

      it('fails on CM_DB_PATH + CM_PORT mismatch and puts CM_PORT in env -u (I6)', () => {
        const sandbox = createSandbox({ withPidFile: true });
        writeEnv(sandbox, failureEnv(sandbox));
        const before = workspaceSnapshot(sandbox);
        const run = runScript(sandbox, spec.script, {
          args: spec.args,
          extraEnv: { CM_DB_PATH: '/inherited/db.sqlite', CM_PORT: String(sandbox.otherPort) },
        });
        expect(run.result.stderr).toContain(
          `HINT: If CM_PORT was inherited too: env -u CM_DB_PATH -u CM_PORT ${failureCommandOf()}`,
        );
        assertFailure(sandbox, run, ['CM_DB_PATH'], {
          stdout: FAILURE_STDOUT[spec.id],
          failureCommand: failureCommandOf(),
          portChoice: { value: String(sandbox.otherPort), numeric: true },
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
          failureCommand: failureCommandOf(),
          portChoice: { value: String(sandbox.otherPort), numeric: true },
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
          failureCommand: failureCommandOf(),
          portChoice: { value: String(sandbox.otherPort), numeric: true },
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
            spec.id === 'restart-nobuild.sh' ? portWarning + portWarning + portWarning : portWarning,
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
      portChoice: { value: String(sandbox.otherPort), numeric: true },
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
// I6: full HINT text, executing the HINT commands, and quoted paths
// =============================================================================

describe('Issue #4916 I6: the HINT shows both CM_PORT choices', () => {
  it('prints the full two-way HINT for an explicit CM_PORT with a DB mismatch', () => {
    const sandbox = createSandbox({ withPidFile: true });
    writeEnv(sandbox, failureEnv(sandbox));
    const before = workspaceSnapshot(sandbox);
    const run = runScript(sandbox, 'scripts/stop.sh', {
      extraEnv: { CM_DB_PATH: '/inherited/db.sqlite', CM_PORT: String(sandbox.otherPort) },
    });
    assertFailure(sandbox, run, ['CM_DB_PATH'], {
      portChoice: { value: String(sandbox.otherPort), numeric: true },
      forbidden: [SECRET, '/dotenv/db.sqlite', '/inherited/db.sqlite'],
    });
    expect(run.result.stderr).toContain(
      'HINT: CM_PORT is also set in the environment; the line you choose decides which server is stopped or started.',
    );
    expect(run.result.stderr).toContain(
      `HINT: If CM_PORT was inherited too: env -u CM_DB_PATH -u CM_PORT scripts/stop.sh`,
    );
    expect(run.result.stderr).toContain(
      `HINT: If you meant port ${sandbox.otherPort}: env -u CM_DB_PATH CM_PORT=${sandbox.otherPort} scripts/stop.sh`,
    );
    expect(workspaceSnapshot(sandbox)).toEqual(before);
  });

  it('prints no numeric port choice for a non-numeric CM_PORT with a DB mismatch', () => {
    const sandbox = createSandbox({ withPidFile: true });
    writeEnv(sandbox, failureEnv(sandbox));
    const before = workspaceSnapshot(sandbox);
    const run = runScript(sandbox, 'scripts/stop.sh', {
      extraEnv: { CM_DB_PATH: '/inherited/db.sqlite', CM_PORT: `${SECRET}_PORT` },
    });
    assertFailure(sandbox, run, ['CM_DB_PATH'], {
      portChoice: { value: `${SECRET}_PORT`, numeric: false },
      forbidden: [SECRET, '/dotenv/db.sqlite', '/inherited/db.sqlite'],
    });
    expect(run.result.stderr).not.toContain('If you meant port');
    expect(run.result.stderr).not.toContain(SECRET);
    expect(workspaceSnapshot(sandbox)).toEqual(before);
  });
});

async function waitForLogOccurrences(
  sandbox: Sandbox,
  line: string,
  expected: number,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (readCalls(sandbox).filter((entry) => entry === line).length >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(
    `call log had fewer than ${expected} "${line}" lines: ${JSON.stringify(readCalls(sandbox))}`,
  );
}

describe('Issue #4916 I6: the emitted HINT lines send kill only to the chosen port', () => {
  async function useHintLine(
    sandbox: Sandbox,
    hint: string,
    options: { expectedNpmStarts?: number } = {},
  ): Promise<{ result: SpawnSyncReturns<string>; delta: string[] }> {
    const startIndex = readCalls(sandbox).length;
    const run = runHintCommand(sandbox, hint, {
      CM_DB_PATH: '/inherited/db.sqlite',
      CM_PORT: String(sandbox.otherPort),
      FAKE_LSOF_MAP: lsofMapFor(sandbox),
    });
    if (options.expectedNpmStarts !== undefined) {
      await waitForLogOccurrences(sandbox, 'npm start', options.expectedNpmStarts);
    }
    return { result: run.result, delta: readCalls(sandbox).slice(startIndex) };
  }

  it('stop.sh: inherited line kills .env port, meant-port line kills the explicit port', async () => {
    const sandbox = createSandbox({ withPidFile: true });
    writeEnv(sandbox, failureEnv(sandbox));
    const before = workspaceSnapshot(sandbox);
    const failed = runScript(sandbox, 'scripts/stop.sh', {
      extraEnv: { CM_DB_PATH: '/inherited/db.sqlite', CM_PORT: String(sandbox.otherPort) },
    });
    assertFailure(sandbox, failed, ['CM_DB_PATH'], {
      portChoice: { value: String(sandbox.otherPort), numeric: true },
      forbidden: [SECRET],
    });
    expect(workspaceSnapshot(sandbox)).toEqual(before);
    const hints = hintCommandsFrom(failed.result.stderr);

    const inherited = await useHintLine(sandbox, hints.inherited);
    expect(inherited.result.status, inherited.result.stderr).toBe(0);
    expectHintsKillOnlyChosenPort(
      inherited.delta,
      sandbox.envPort,
      sandbox.serverPid,
      sandbox.otherPort,
      sandbox.otherServerPid,
    );

    const meant = await useHintLine(sandbox, hints.meant);
    expect(meant.result.status, meant.result.stderr).toBe(0);
    expectHintsKillOnlyChosenPort(
      meant.delta,
      sandbox.otherPort,
      sandbox.otherServerPid,
      sandbox.envPort,
      sandbox.serverPid,
    );
  });

  it('restart-nobuild child: inherited line kills .env port, meant-port line kills the explicit port', async () => {
    const sandbox = createSandbox({ withPidFile: true });
    writeEnv(sandbox, failureEnv(sandbox));
    const before = workspaceSnapshot(sandbox);
    const failed = runScript(sandbox, 'scripts/restart-nobuild.sh', {
      extraEnv: { CM_DB_PATH: '/inherited/db.sqlite', CM_PORT: String(sandbox.otherPort) },
    });
    const failureCommand = quotedCommand(['scripts/restart-nobuild.sh']);
    assertFailure(sandbox, failed, ['CM_DB_PATH'], {
      stdout: '',
      failureCommand,
      portChoice: { value: String(sandbox.otherPort), numeric: true },
      forbidden: [SECRET],
    });
    expect(workspaceSnapshot(sandbox)).toEqual(before);
    const hints = hintCommandsFrom(failed.result.stderr);
    expect(hints.inherited).toContain('scripts/restart-nobuild.sh');
    expect(hints.meant).toContain('scripts/restart-nobuild.sh');
    expect(hints.inherited).not.toContain('stop-server.sh');
    expect(hints.meant).not.toContain('stop-server.sh');

    const inherited = await useHintLine(sandbox, hints.inherited, { expectedNpmStarts: 1 });
    expect(inherited.result.status, inherited.result.stderr).toBe(0);
    expectHintsKillOnlyChosenPort(
      inherited.delta,
      sandbox.envPort,
      sandbox.serverPid,
      sandbox.otherPort,
      sandbox.otherServerPid,
    );
    expect(inherited.delta).toContain('nohup npm start');
    expect(inherited.delta).toContain('npm start');

    const meant = await useHintLine(sandbox, hints.meant, { expectedNpmStarts: 2 });
    expect(meant.result.status, meant.result.stderr).toBe(0);
    expectHintsKillOnlyChosenPort(
      meant.delta,
      sandbox.otherPort,
      sandbox.otherServerPid,
      sandbox.envPort,
      sandbox.serverPid,
    );
    expect(meant.delta).toContain('nohup npm start');
    expect(meant.delta).toContain('npm start');
  });
});

describe('Issue #4916: the HINT command keeps the script and options first invoked (r2)', () => {
  const cases = [
    { label: 'stop.sh', script: 'scripts/stop.sh', args: [] as string[] },
    { label: 'stop-server.sh', script: 'scripts/stop-server.sh', args: [] as string[] },
    { label: 'start.sh --daemon', script: 'scripts/start.sh', args: ['--daemon'] },
    { label: 'build-and-start.sh --daemon', script: 'scripts/build-and-start.sh', args: ['--daemon'] },
    { label: 'restart-nobuild.sh', script: 'scripts/restart-nobuild.sh', args: [] as string[] },
  ];

  for (const item of cases) {
    it(`${item.label}: both HINT lines name the same script and options`, () => {
      const sandbox = createSandbox({ withPidFile: true });
      writeEnv(sandbox, failureEnv(sandbox));
      const failed = runScript(sandbox, item.script, {
        args: item.args,
        extraEnv: { CM_DB_PATH: '/inherited/db.sqlite', CM_PORT: String(sandbox.otherPort) },
      });
      const expectedCommand = quotedCommand([item.script, ...item.args]);
      assertFailure(sandbox, failed, ['CM_DB_PATH'], {
        stdout: '',
        failureCommand: expectedCommand,
        portChoice: { value: String(sandbox.otherPort), numeric: true },
        forbidden: [SECRET],
      });
      const hints = hintCommandsFrom(failed.result.stderr);
      expect(hints.inherited.endsWith(` ${expectedCommand}`)).toBe(true);
      expect(hints.meant.endsWith(` ${expectedCommand}`)).toBe(true);
    });
  }
});

describe('Issue #4916 I6: HINT command words are quoted for paths with spaces', () => {
  it('quotes a project path with spaces and the emitted HINT command still works', () => {
    const sandbox = createSandbox({ projectName: 'project with space' });
    writeEnv(sandbox, failureEnv(sandbox));
    const scriptPath = path.join(sandbox.project, 'scripts/stop.sh');
    const run = runScript(sandbox, 'scripts/stop.sh', {
      absolute: true,
      extraEnv: { CM_DB_PATH: '/inherited/db.sqlite' },
    });
    expect(run.result.status).not.toBe(0);
    expect(run.result.stderr).toBe(
      expectedErrorStderr(
        envPathOf(sandbox),
        ['CM_DB_PATH'],
        quotedCommand([scriptPath]),
      ),
    );
    expect(run.result.stderr).toContain('project\\ with\\ space/scripts/stop.sh');
    const hint = singleHintCommandFrom(run.result.stderr);
    const executed = runHintCommand(sandbox, hint, {
      CM_DB_PATH: '/inherited/db.sqlite',
      ...successExtras(sandbox, sandbox.envPort, true),
    });
    expect(executed.result.status, executed.result.stderr).toBe(0);
    const calls = readCalls(sandbox);
    expect(calls).toContain(lsofLine(sandbox.envPort));
    expect(calls).toContain(`kill ${sandbox.serverPid}`);
  });
});

describe('Issue #4916: documentation never recommends env -u CM_DB_PATH without CM_PORT', () => {
  const DOC_FILES = [
    '.claude/skills/rebuild/SKILL.md',
    'docs/DEPLOYMENT.md',
    'docs/en/DEPLOYMENT.md',
  ] as const;

  it('has no fixed env -u CM_DB_PATH example that omits CM_PORT', () => {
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
    expect(unsafeFixedEnvHintLines('env -u CM_DB_PATH -u CM_PORT ./scripts/stop.sh')).toEqual([]);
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

function expectedStatusStdout(sandbox: Sandbox, port: number, dbPath: string): string {
  return [
    'CommandMate Status',
    '==================',
    '',
    'Process:',
    `  Port: ${port}`,
    `  PID: ${sandbox.serverPid}`,
    '',
    'Health Check:',
    '  ✓ Application is healthy (HTTP 200)',
    '',
    'Database:',
    `  Path: ${dbPath}`,
    '  Size: 4.0K',
    '',
    '',
  ].join('\n');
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
          expectedErrorStderr(envPathOf(sandbox), ['CM_DB_PATH'], run.command) + READ_ONLY_WARNING,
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
          expectedErrorStderr(envPathOf(sandbox), ['CM_ROOT_DIR'], run.command) + READ_ONLY_WARNING,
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
      expectedErrorStderr(envPathOf(sandbox), ['CM_DB_PATH'], './scripts/stop.sh'),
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
    expect(run.result.stdout).toBe('Restarting CommandMate...\nStopping...\nStarting...\n');
    expect(run.result.stderr).toBe(
      expectedErrorStderr(envPathOf(sandbox), ['CM_DB_PATH'], './scripts/stop.sh') +
        expectedErrorStderr(envPathOf(sandbox), ['CM_DB_PATH'], './scripts/start.sh'),
    );
    expect(readCalls(sandbox)).toEqual(['sleep 2']);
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
