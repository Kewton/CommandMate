/**
 * Issue #5002: startup outcomes of scripts/start.sh --daemon and
 * scripts/build-and-start.sh --daemon.
 *
 * Copies of the scripts run in a temporary directory with fake nohup, npm,
 * sleep, kill and lsof. No real server, port 3000/60301, home directory or PID
 * is touched.
 *
 * @vitest-environment node
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
  assertSubprocessCompleted,
} from '@tests/helpers/real-shell-budget';
import { removeTempDir } from '@tests/helpers/temp-dir';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SYS_TOOLS = [
  'dirname',
  'basename',
  'mkdir',
  'chmod',
  'rm',
  'mv',
  'wc',
  'cat',
  'head',
  'tail',
  'tr',
  'grep',
  'sort',
  'cut',
  'sed',
  'env',
  'ps',
  'awk',
];

const tempDirs: string[] = [];
let port = 0;

beforeAll(async () => {
  port = await allocatePort();
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTempDir(dir);
});

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const candidate = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        if (candidate > 0 && candidate !== 3000 && candidate !== 60301) {
          resolve(candidate);
        } else {
          allocatePort().then(resolve, reject);
        }
      });
    });
  });
}

const BASH_ENV_SCRIPT = `
unset SECONDS
SECONDS=0
_cm_sleep_calls=0

sleep() {
  _cm_dur="$1"
  if [ -n "\${FAKE_WAIT_MARKER:-}" ] && [ ! -f "$FAKE_WAIT_MARKER" ]; then
    _cm_waits=0
    while [ ! -f "$FAKE_WAIT_MARKER" ] && [ "$_cm_waits" -lt 500 ]; do
      /bin/sleep 0.01
      _cm_waits=$((_cm_waits + 1))
    done
  fi
  printf 'sleep %s\\n' "$*" >> "$FAKE_LOG"
  if [ "\${FAKE_SLEEP_ADVANCE:-0}" = 1 ]; then
    case "$_cm_dur" in
      ''|*[!0-9]*) ;;
      *) SECONDS=$((SECONDS + _cm_dur)) ;;
    esac
  fi
  _cm_sleep_calls=$((_cm_sleep_calls + 1))
  if [ -n "\${FAKE_SLEEP_REWIND_AT:-}" ] && [ "$_cm_sleep_calls" = "$FAKE_SLEEP_REWIND_AT" ]; then
    SECONDS=$((SECONDS - 3600))
  fi
}

kill() {
  printf 'kill %s\\n' "$*" >> "$FAKE_LOG"
  if [ "$1" != "-0" ]; then
    printf '%s\\n' "$*" >> "$FAKE_STATE_DIR/signals"
    return 0
  fi
  _cm_count_file="$FAKE_STATE_DIR/kill-count"
  _cm_n=0
  if [ -f "$_cm_count_file" ]; then
    IFS= read -r _cm_n < "$_cm_count_file"
  fi
  _cm_n=$((_cm_n + 1))
  printf '%s\\n' "$_cm_n" > "$_cm_count_file"
  if [ -n "\${FAKE_KILL_FALSE_AT:-}" ] && [ "$_cm_n" -eq "$FAKE_KILL_FALSE_AT" ]; then
    return 1
  fi
  if [ -n "\${FAKE_KILL_FALSE_FROM:-}" ] && [ "$_cm_n" -ge "$FAKE_KILL_FALSE_FROM" ]; then
    return 1
  fi
  return 0
}

if [ "\${FAKE_LSOF_PRESENT:-1}" = 1 ]; then
lsof() {
  printf 'lsof %s\\n' "$*" >> "$FAKE_LOG"
  if [ "\${FAKE_LSOF_MODE:-open}" = unknown ] && [ -f "$FAKE_STATE_DIR/after-start" ]; then
    echo "lsof: cannot read the kernel tables" >&2
    return 2
  fi
  if [ ! -f "$FAKE_PROJECT/logs/server.pid" ]; then
    return 0
  fi
  _cm_pid=""
  IFS= read -r _cm_pid < "$FAKE_PROJECT/logs/server.pid" || true
  case "\${FAKE_LSOF_MODE:-open}" in
    open) printf '%s\\n' "$_cm_pid" ;;
    other) printf '%s\\n' "\${FAKE_OTHER_PID:-999999}" ;;
    never) ;;
    from)
      _cm_cf="$FAKE_STATE_DIR/lsof-count"
      _cm_n=0
      if [ -f "$_cm_cf" ]; then
        IFS= read -r _cm_n < "$_cm_cf"
      fi
      _cm_n=$((_cm_n + 1))
      printf '%s\\n' "$_cm_n" > "$_cm_cf"
      if [ "$_cm_n" -ge "\${FAKE_LSOF_OPEN_AT:-1}" ]; then
        printf '%s\\n' "$_cm_pid"
      fi
      ;;
  esac
  return 0
}
fi
`;

const FAKE_NOHUP = `#!/bin/bash
printf 'nohup %s\\n' "$*" >> "$FAKE_LOG"
exec "$@"
`;

const FAKE_NPM = `#!/bin/bash
printf 'npm %s\\n' "$*" >> "$FAKE_LOG"
if [ "$1" = "run" ]; then
  exit 0
fi
if [ "$1" = "start" ]; then
  printf '%s\\n' "$$" > "$FAKE_STARTED_PID_FILE"
  if [ -n "\${FAKE_REMOVE_LSOF_PATH:-}" ]; then
    rm -f "$FAKE_REMOVE_LSOF_PATH"
  fi
  if [ -n "\${FAKE_TRUNCATE_LOG:-}" ]; then
    : > "$FAKE_TRUNCATE_LOG"
  fi
  if [ -n "\${FAKE_UNLINK_LOG:-}" ]; then
    rm -f "$FAKE_UNLINK_LOG"
  fi
  if [ -n "\${FAKE_LOG_CONTENT_FILE:-}" ]; then
    cat "$FAKE_LOG_CONTENT_FILE"
  fi
  : > "$FAKE_STATE_DIR/after-start"
  : > "$FAKE_WAIT_MARKER"
fi
exit 0
`;

const FAKE_LSOF_STUB = `#!/bin/bash
printf 'lsof %s\\n' "$*" >> "$FAKE_LOG"
exit 0
`;

const LOG_PATH = '<PROJECT>/logs/server.log';
const LSOF_CALL = 'lsof -nP -iTCP:<PORT> -sTCP:LISTEN -t +w';
const KILL_CALL = 'kill -0 <PID>';
const SPAWN_CALLS = ['nohup npm start', 'npm start', 'sleep 1'];
const FAIL_LINE = `✗ Server failed to start. Check logs: ${LOG_PATH}`;
const NOT_FOUND_LINE = `The log of this start was not found: ${LOG_PATH}`;
const WROTE_NOTHING_LINE = `The server wrote nothing to its log: ${LOG_PATH}`;
const FINAL_STARTING_MESSAGE =
  'Server is still starting (PID: <PID>). It has NOT been confirmed to be usable yet.';
const FINAL_LOG_LINE = `Log file: ${LOG_PATH}`;
const NOTICE_LINE = `Server is still starting (PID: <PID>). Log file: ${LOG_PATH}. Press Ctrl+C to stop waiting; the server also stops.`;

interface ScriptSpec {
  id: string;
  script: 'start.sh' | 'build-and-start.sh';
  args: string[];
  showPort: boolean;
}

const SCRIPTS: readonly ScriptSpec[] = [
  { id: 'start.sh --daemon', script: 'start.sh', args: ['--daemon'], showPort: true },
  {
    id: 'build-and-start.sh --daemon',
    script: 'build-and-start.sh',
    args: ['--daemon'],
    showPort: false,
  },
];

function prefixCalls(spec: ScriptSpec): string[] {
  return spec.script === 'start.sh'
    ? [LSOF_CALL]
    : ['npm run db:init', LSOF_CALL, 'npm run build:all'];
}

function repeatCalls(calls: readonly string[], times: number): string[] {
  return Array.from({ length: times }, () => [...calls]).flat();
}

function successBlock(spec: ScriptSpec, unverified = false): string[] {
  const lines = ['✓ Server started successfully (PID: <PID>)'];
  if (unverified) lines.push('  Listening port: not verified');
  if (spec.showPort) lines.push('  Port:     <PORT>');
  lines.push(
    `  Log file: ${LOG_PATH}`,
    '  PID file: <PROJECT>/logs/server.pid',
    '',
    `To view logs:  tail -f ${LOG_PATH}`,
    'To stop:       CM_PORT=<PORT> ./scripts/stop-server.sh',
  );
  return lines;
}

interface Observed {
  exitCode: number | null;
  successLines: string[];
  stillStartingLines: string[];
  notConfirmedUsableLines: string[];
  failureLines: string[];
  reasonLines: string[];
  pidFile: string;
  calledCommands: string[];
  stderrLines: string[];
}

type Expected = Observed;

interface World {
  root: string;
  project: string;
  bin: string;
  sysBin: string;
  state: string;
  home: string;
  tmp: string;
  bashEnv: string;
  log: string;
  startedPidFile: string;
  marker: string;
  logPath: string;
  pidPath: string;
}

function linkTool(dir: string, name: string): void {
  for (const base of ['/bin', '/usr/bin', '/usr/sbin', '/sbin']) {
    const source = path.join(base, name);
    if (fs.existsSync(source)) {
      fs.symlinkSync(source, path.join(dir, name));
      return;
    }
  }
  throw new Error(`required test tool not found: ${name}`);
}

function makeWorld(): World {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-5002-scripts-')));
  tempDirs.push(root);
  const project = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  const sysBin = path.join(root, 'sysbin');
  const state = path.join(root, 'state');
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  for (const dir of [
    project,
    path.join(project, 'scripts', 'lib'),
    path.join(project, 'logs'),
    path.join(project, 'dist', 'server'),
    bin,
    sysBin,
    state,
    home,
    tmp,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const name of ['start.sh', 'build-and-start.sh', 'load-env.sh', 'lib/port-pids.sh']) {
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts', name), path.join(project, 'scripts', name));
  }
  for (const name of SYS_TOOLS) linkTool(sysBin, name);
  const bashEnv = path.join(root, 'bash-env.sh');
  fs.writeFileSync(bashEnv, BASH_ENV_SCRIPT);
  const log = path.join(root, 'calls.log');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(bin, 'nohup'), FAKE_NOHUP, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npm'), FAKE_NPM, { mode: 0o755 });
  fs.writeFileSync(path.join(project, 'dist', 'server', 'server.js'), '// stub\n');
  fs.writeFileSync(
    path.join(project, '.env'),
    `CM_PORT=${port}\nCM_DB_PATH=${project}/data/test.db\nCM_ROOT_DIR=${project}/repos\n`,
  );
  return {
    root,
    project,
    bin,
    sysBin,
    state,
    home,
    tmp,
    bashEnv,
    log,
    startedPidFile: path.join(root, 'started-pid'),
    marker: path.join(root, 'nohup-started'),
    logPath: path.join(project, 'logs', 'server.log'),
    pidPath: path.join(project, 'logs', 'server.pid'),
  };
}

function normalize(text: string, world: World, startedPid: number | null): string {
  let out = text.split(world.project).join('<PROJECT>');
  out = out.split(`-iTCP:${port}`).join('-iTCP:<PORT>');
  out = out.split(`CM_PORT=${port}`).join('CM_PORT=<PORT>');
  out = out.split(`Port:     ${port}`).join('Port:     <PORT>');
  if (startedPid !== null) out = out.split(String(startedPid)).join('<PID>');
  out = out.split(String(port)).join('<PORT>');
  return out;
}

function readLines(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  return text === '' ? [] : text.replace(/\n$/, '').split('\n');
}

function observe(world: World, result: { status: number | null; stdout: string; stderr: string }): Observed {
  let startedPid: number | null = null;
  if (fs.existsSync(world.startedPidFile)) {
    const parsed = Number(fs.readFileSync(world.startedPidFile, 'utf8').trim());
    if (Number.isInteger(parsed) && parsed > 0) startedPid = parsed;
  }
  const normalizeLine = (line: string): string => normalize(line, world, startedPid);
  const stdoutLines = result.stdout === '' ? [] : result.stdout.replace(/\n$/, '').split('\n').map(normalizeLine);
  const stderrLines =
    result.stderr === '' ? [] : result.stderr.replace(/\n$/, '').split('\n').map(normalizeLine);

  const successIndex = stdoutLines.findIndex((line) =>
    line.startsWith('✓ Server started successfully')
  );
  const failureIndex = stdoutLines.findIndex((line) =>
    line.startsWith('✗ Server failed to start. Check logs: ')
  );
  const firstStartingIndex = stdoutLines.findIndex((line) => line.includes('still starting'));

  const successLines = successIndex >= 0 ? stdoutLines.slice(successIndex) : [];
  const stillStartingLines =
    successIndex === -1 && failureIndex === -1 && firstStartingIndex >= 0
      ? stdoutLines.slice(firstStartingIndex)
      : [];
  const failureLines = failureIndex >= 0 ? [stdoutLines[failureIndex]] : [];
  const reasonLines = failureIndex >= 0 ? stdoutLines.slice(failureIndex + 1) : [];
  const notConfirmedUsableLines = stdoutLines.filter((line) =>
    line.includes('NOT been confirmed to be usable yet')
  );

  let pidFile = 'removed';
  if (fs.existsSync(world.pidPath)) {
    const content = fs.readFileSync(world.pidPath, 'utf8').trim();
    pidFile =
      startedPid !== null && content === String(startedPid)
        ? 'kept:<PID>'
        : `kept:other(${normalize(content, world, startedPid)})`;
  }

  const calledCommands = readLines(world.log).map(normalizeLine);
  return {
    exitCode: result.status,
    successLines,
    stillStartingLines,
    notConfirmedUsableLines,
    failureLines,
    reasonLines,
    pidFile,
    calledCommands,
    stderrLines,
  };
}

interface Scenario {
  name: string;
  lsofPresent?: boolean;
  lsofMode?: 'open' | 'from' | 'never' | 'unknown' | 'other';
  lsofOpenAt?: number;
  removeLsofOnStart?: boolean;
  advance?: boolean;
  rewindSleepAt?: number;
  killFalseFrom?: number;
  killFalseAt?: number;
  initialLog?: string;
  npmOutput?: string;
  truncateLog?: boolean;
  unlinkLog?: boolean;
  otherPid?: string;
  expected: (spec: ScriptSpec) => Expected;
}

function successExpected(
  spec: ScriptSpec,
  waitCalls: readonly string[],
  unverified = false
): Expected {
  return {
    exitCode: 0,
    successLines: successBlock(spec, unverified),
    stillStartingLines: [],
    notConfirmedUsableLines: [],
    failureLines: [],
    reasonLines: [],
    pidFile: 'kept:<PID>',
    calledCommands: [...prefixCalls(spec), ...SPAWN_CALLS, ...waitCalls],
    stderrLines: [],
  };
}

function failureExpected(
  spec: ScriptSpec,
  waitCalls: readonly string[],
  reasonLines: readonly string[]
): Expected {
  return {
    exitCode: 1,
    successLines: [],
    stillStartingLines: [],
    notConfirmedUsableLines: [],
    failureLines: [FAIL_LINE],
    reasonLines: [...reasonLines],
    pidFile: 'removed',
    calledCommands: [...prefixCalls(spec), ...SPAWN_CALLS, ...waitCalls],
    stderrLines: [],
  };
}

function stillStartingExpected(
  spec: ScriptSpec,
  waitCalls: readonly string[],
  notices: number
): Expected {
  return {
    exitCode: 0,
    successLines: [],
    stillStartingLines: [
      ...Array.from({ length: notices }, () => NOTICE_LINE),
      FINAL_STARTING_MESSAGE,
      FINAL_LOG_LINE,
    ],
    notConfirmedUsableLines: [FINAL_STARTING_MESSAGE],
    failureLines: [],
    reasonLines: [],
    pidFile: 'kept:<PID>',
    calledCommands: [...prefixCalls(spec), ...SPAWN_CALLS, ...waitCalls],
    stderrLines: [],
  };
}

const IMMEDIATE_OPEN_CALLS = [KILL_CALL, LSOF_CALL, 'sleep 3', KILL_CALL];
const FAILED_BEFORE_OPEN_CALLS = [KILL_CALL];
const FIVE_CALLS = [
  ...repeatCalls([KILL_CALL, LSOF_CALL, 'sleep 1'], 4),
  KILL_CALL,
  LSOF_CALL,
  KILL_CALL,
];
const UNKNOWN_WAIT_CALLS = [
  ...repeatCalls([KILL_CALL, LSOF_CALL, 'sleep 1'], 3),
  KILL_CALL,
  LSOF_CALL,
  KILL_CALL,
];
const MISSING_LSOF_WAIT_CALLS = [
  ...repeatCalls([KILL_CALL, 'sleep 1'], 3),
  KILL_CALL,
  KILL_CALL,
];
const CAP_GROUPS = repeatCalls([KILL_CALL, LSOF_CALL, 'sleep 1'], 300);
const NOTICE_GROUPS = repeatCalls([KILL_CALL, LSOF_CALL, 'sleep 1'], 299);
const CAP_WAIT_CALLS = [...CAP_GROUPS, KILL_CALL, LSOF_CALL];
const NOTICE_WAIT_CALLS = [...NOTICE_GROUPS, KILL_CALL, LSOF_CALL];
const CAP_EXITED_WAIT_CALLS = [...CAP_GROUPS, KILL_CALL];
const CAP_OPEN_WAIT_CALLS = [
  ...NOTICE_GROUPS,
  KILL_CALL,
  LSOF_CALL,
  KILL_CALL,
];
const REWIND_WAIT_CALLS = [
  KILL_CALL,
  LSOF_CALL,
  'sleep 1',
  KILL_CALL,
  LSOF_CALL,
  'sleep 3',
  KILL_CALL,
];

function reasonInputLines(): string[] {
  const lines: string[] = [];
  for (let index = 1; index <= 25; index += 1) {
    if (index <= 5) lines.push(`DROPPED_LINE_${index}`);
    else if (index <= 23) lines.push(`KEPT_LINE_${index}`);
    else if (index === 24) lines.push('CTRL_LINE:\u0007A\u0001B\u001bC\u007f');
    else lines.push('Y'.repeat(600));
  }
  return lines;
}

const REASON_INPUT = `${reasonInputLines().join('\n')}\n`;
const EXPECTED_REASON_LINES = [
  ...Array.from({ length: 18 }, (_, index) => `KEPT_LINE_${index + 6}`),
  'CTRL_LINE:ABC',
  'Y'.repeat(500),
];

const SCENARIOS: readonly Scenario[] = [
  {
    name: 'すぐ開く',
    lsofMode: 'open',
    expected: (spec) => successExpected(spec, IMMEDIATE_OPEN_CALLS),
  },
  {
    name: '5 回目で開く',
    lsofMode: 'from',
    lsofOpenAt: 5,
    advance: true,
    expected: (spec) => successExpected(spec, FIVE_CALLS),
  },
  {
    name: '開く前に終わる',
    lsofMode: 'never',
    killFalseFrom: 1,
    npmOutput: 'SCRIPT_REASON: server exited during startup\n',
    expected: (spec) =>
      failureExpected(spec, FAILED_BEFORE_OPEN_CALLS, ['SCRIPT_REASON: server exited during startup']),
  },
  {
    name: '開いた後、約 4 秒までに終わる',
    lsofMode: 'open',
    killFalseAt: 2,
    npmOutput: 'SCRIPT_REASON: server exited after opening\n',
    expected: (spec) =>
      failureExpected(spec, IMMEDIATE_OPEN_CALLS, [
        'SCRIPT_REASON: server exited after opening',
      ]),
  },
  {
    name: 'ずっと開かず生きている（上限）',
    lsofMode: 'never',
    expected: (spec) => stillStartingExpected(spec, CAP_WAIT_CALLS, 0),
  },
  {
    name: '上限に来た時に終わっている',
    lsofMode: 'never',
    killFalseFrom: 301,
    npmOutput: 'SCRIPT_REASON: server exited at the cap\n',
    expected: (spec) =>
      failureExpected(spec, CAP_EXITED_WAIT_CALLS, ['SCRIPT_REASON: server exited at the cap']),
  },
  {
    name: '上限に来た時に開いている',
    lsofMode: 'from',
    lsofOpenAt: 300,
    advance: true,
    expected: (spec) => successExpected(spec, CAP_OPEN_WAIT_CALLS),
  },
  {
    name: '待つ間に時計が 1 時間戻っても、開いた後の待ちは 3 秒',
    lsofMode: 'from',
    lsofOpenAt: 2,
    advance: true,
    rewindSleepAt: 2,
    expected: (spec) => successExpected(spec, REWIND_WAIT_CALLS),
  },
  {
    name: 'lsof が無い',
    lsofPresent: false,
    lsofMode: 'never',
    removeLsofOnStart: true,
    advance: true,
    expected: (spec) => successExpected(spec, MISSING_LSOF_WAIT_CALLS, true),
  },
  {
    name: 'lsof の答えが分からない',
    lsofMode: 'unknown',
    advance: true,
    expected: (spec) => successExpected(spec, UNKNOWN_WAIT_CALLS, true),
  },
  {
    name: '前の起動の行が理由に出ない',
    lsofMode: 'never',
    killFalseFrom: 1,
    initialLog: 'OLD_RUN_LINE_1\nOLD_RUN_LINE_2\n',
    npmOutput: 'NEW_REASON_1\nNEW_REASON_2\n',
    expected: (spec) =>
      failureExpected(spec, FAILED_BEFORE_OPEN_CALLS, ['NEW_REASON_1', 'NEW_REASON_2']),
  },
  {
    name: '20 行・500 字・制御の字',
    lsofMode: 'never',
    killFalseFrom: 1,
    initialLog: 'PREVIOUS_RUN_LINE\n',
    npmOutput: REASON_INPUT,
    expected: (spec) =>
      failureExpected(spec, FAILED_BEFORE_OPEN_CALLS, EXPECTED_REASON_LINES),
  },
  {
    name: 'ログが短くなった時は見つからないと言う',
    lsofMode: 'never',
    killFalseFrom: 1,
    initialLog: 'OLD_LOG_LINE\n'.repeat(20),
    truncateLog: true,
    expected: (spec) => failureExpected(spec, FAILED_BEFORE_OPEN_CALLS, [NOT_FOUND_LINE]),
  },
  {
    name: 'ログに 1 行も無い時は書かなかったと言う',
    lsofMode: 'never',
    killFalseFrom: 1,
    initialLog: 'OLD_LOG_LINE\n',
    npmOutput: '\n\n',
    expected: (spec) => failureExpected(spec, FAILED_BEFORE_OPEN_CALLS, [WROTE_NOTHING_LINE]),
  },
  {
    name: 'ログのファイルが無くなった時は見つからないと言う',
    lsofMode: 'never',
    killFalseFrom: 1,
    initialLog: 'OLD_LOG_LINE\n',
    unlinkLog: true,
    expected: (spec) => failureExpected(spec, FAILED_BEFORE_OPEN_CALLS, [NOT_FOUND_LINE]),
  },
  {
    name: 'ログに 1 バイトも書かない時は書かなかったと言う',
    lsofMode: 'never',
    killFalseFrom: 1,
    initialLog: 'OLD_LOG_LINE\n',
    expected: (spec) => failureExpected(spec, FAILED_BEFORE_OPEN_CALLS, [WROTE_NOTHING_LINE]),
  },
  {
    name: '待つ間の知らせの文と間隔',
    lsofMode: 'never',
    advance: true,
    expected: (spec) => stillStartingExpected(spec, NOTICE_WAIT_CALLS, 5),
  },
  {
    name: '失敗しても、ほかのサーバーへ signal を送らない',
    lsofMode: 'other',
    otherPid: '987654',
    killFalseAt: 2,
    npmOutput: 'SCRIPT_REASON: failed while another server listens\n',
    expected: (spec) =>
      failureExpected(spec, IMMEDIATE_OPEN_CALLS, [
        'SCRIPT_REASON: failed while another server listens',
      ]),
  },
];

const ROWS = SCRIPTS.flatMap((spec) =>
  SCENARIOS.map((scenario) => ({
    label: `${spec.id}: ${scenario.name}`,
    spec,
    scenario,
  }))
);

describe('Issue #5002: start scripts distinguish listening, exited and still starting', () => {
  it.each(ROWS)('$label', ({ spec, scenario }) => {
    const world = makeWorld();
    if (scenario.initialLog !== undefined) {
      fs.writeFileSync(world.logPath, scenario.initialLog, { mode: 0o600 });
    }
    if (scenario.npmOutput !== undefined) {
      const contentPath = path.join(world.root, 'npm-output.txt');
      fs.writeFileSync(contentPath, scenario.npmOutput);
    }
    if (scenario.lsofPresent === false) {
      fs.writeFileSync(path.join(world.bin, 'lsof'), FAKE_LSOF_STUB, { mode: 0o755 });
    }
    const env: NodeJS.ProcessEnv = {
      PATH: `${world.bin}:${world.sysBin}`,
      HOME: world.home,
      TMPDIR: world.tmp,
      LC_ALL: 'C',
      LANG: 'C',
      NODE_ENV: 'test',
      BASH_ENV: world.bashEnv,
      FAKE_LOG: world.log,
      FAKE_STATE_DIR: world.state,
      FAKE_PROJECT: world.project,
      FAKE_STARTED_PID_FILE: world.startedPidFile,
      FAKE_WAIT_MARKER: world.marker,
      FAKE_LSOF_PRESENT: scenario.lsofPresent === false ? '0' : '1',
      FAKE_LSOF_MODE: scenario.lsofMode ?? 'open',
      FAKE_SLEEP_ADVANCE: scenario.advance === true ? '1' : '0',
    };
    if (scenario.npmOutput !== undefined) {
      env.FAKE_LOG_CONTENT_FILE = path.join(world.root, 'npm-output.txt');
    }
    if (scenario.removeLsofOnStart === true) {
      env.FAKE_REMOVE_LSOF_PATH = path.join(world.bin, 'lsof');
    }
    if (scenario.lsofOpenAt !== undefined) {
      env.FAKE_LSOF_OPEN_AT = String(scenario.lsofOpenAt);
    }
    if (scenario.rewindSleepAt !== undefined) {
      env.FAKE_SLEEP_REWIND_AT = String(scenario.rewindSleepAt);
    }
    if (scenario.unlinkLog === true) {
      env.FAKE_UNLINK_LOG = world.logPath;
    }
    if (scenario.killFalseFrom !== undefined) {
      env.FAKE_KILL_FALSE_FROM = String(scenario.killFalseFrom);
    }
    if (scenario.killFalseAt !== undefined) {
      env.FAKE_KILL_FALSE_AT = String(scenario.killFalseAt);
    }
    if (scenario.truncateLog === true) {
      env.FAKE_TRUNCATE_LOG = world.logPath;
    }
    if (scenario.otherPid !== undefined) {
      env.FAKE_OTHER_PID = scenario.otherPid;
    }

    const result = spawnSync(
      '/bin/bash',
      [path.join(world.project, 'scripts', spec.script), ...spec.args],
      {
        cwd: world.project,
        env,
        encoding: 'utf8',
        timeout: REAL_SHELL_SUBPROCESS_TIMEOUT_MS,
      }
    );
    assertSubprocessCompleted(result, `${spec.script} ${spec.args.join(' ')}`);
    expect(observe(world, result)).toStrictEqual(scenario.expected(spec));
  });
});
